import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { EnvironmentValueResolver, SecretStore } from "@lando/sdk/services";
import { Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Result, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { ExecutionAdmission } from "../../src/execution/admission.ts";
import { pinExecutionRoots } from "../../src/execution/roots.ts";
import { admittedShellRun } from "../../src/execution/shell-receiver.ts";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import { provideRuntime, runtimeServiceContext } from "../../src/runtime/observability.ts";
import { CurrentOperationScope, withFreshOperationScope } from "../../src/runtime/operation-scope.ts";
import { layer } from "../../src/services/environment-value-resolver.ts";

const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "private-capture-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: root,
    policy: {
      sourceRoots: [root],
      operations: ["host-shell", "service"],
      mutableEnvironments: [{ kind: "borrowed", appId: "web" }],
      secretReferences: ["FIXTURE"],
    },
  });
  return { root, options };
};

test("two captured contexts use the caller and reject cross-owner replay before dispatch", async () => {
  const { root, options } = await fixture();
  const calls: string[] = [];
  const shell = admittedShellRun({
    run: (_spec, opts) => {
      calls.push("host");
      expect(opts?.cwd).toBe(root);
      return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
    },
  });
  const resolver = layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RedactionService, makeRedactionService()),
        Layer.succeed(SecretStore, {
          id: "fixture",
          get: () =>
            Effect.sync(() => {
              calls.push("read");
              return "synthetic";
            }),
          has: () => Effect.die("unexpected"),
          list: Effect.die("unexpected"),
        }),
      ),
    ),
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = () =>
          withFreshOperationScope(
            Effect.context<never>().pipe(
              Effect.provideService(ExecutionAdmission, {
                authorizeSecret: () => Effect.die("stale secret"),
                authorizeHost: () => Effect.die("stale host"),
              }),
            ),
          );
        const outer = yield* capture();
        const inner = yield* capture();
        expect(Context.get(outer, CurrentOperationScope)).not.toBe(Context.get(inner, CurrentOperationScope));
        for (const ctx of [outer, inner]) {
          expect(Context.get(runtimeServiceContext(ctx), ExecutionAdmission)).toBeUndefined();
          expect(Context.get(runtimeServiceContext(ctx), CurrentOperationScope)).toBeUndefined();
        }
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        const host = shell("inert", { cwd: root });
        const secret = session.resolveEnvironment({ V: { _tag: "SecretRef", reference: "FIXTURE" } });
        const handler = () =>
          provideRuntime(
            provideRuntime(
              Effect.gen(function* () {
                const decision = yield* ExecutionAdmission;
                if (!decision) return yield* Effect.die("missing admission");
                return {
                  decision,
                  scope: yield* CurrentOperationScope,
                  host: yield* Effect.result(host),
                  secret: yield* Effect.result(secret),
                };
              }),
              inner,
            ),
            outer,
          );
        const first = yield* withFreshOperationScope(retainExecutionOwner(options, handler));
        const second = yield* withFreshOperationScope(
          retainExecutionOwner(
            { ...options, policy: { ...options.policy, operations: ["service"], secretReferences: [] } },
            handler,
          ),
        );
        const run = (owner: typeof first) =>
          withFreshOperationScope(
            Effect.gen(function* () {
              const scope = yield* CurrentOperationScope;
              const out = yield* owner.invoke({ name: "fixture" }, undefined);
              expect(out.scope).toBe(scope);
              return out;
            }),
          );
        const allowed = yield* run(first);
        expect(Result.isSuccess(allowed.host)).toBe(true);
        expect(Result.getOrThrow(allowed.secret).V).toBe("synthetic");
        expect(calls).toEqual(["host", "read"]);
        const denied = yield* run(second);
        expect(Result.getOrThrow(Result.flip(denied.host))._tag).toBe("ExecutionPolicyError");
        expect(Result.getOrThrow(Result.flip(denied.secret))._tag).toBe("ExecutionPolicyError");
        expect(denied.decision).not.toBe(allowed.decision);
        expect(denied.scope).not.toBe(allowed.scope);
        for (const decision of [allowed.decision, denied.decision]) {
          expect(
            (yield* Effect.flip(host.pipe(Effect.provideService(ExecutionAdmission, decision))))._tag,
          ).toBe("ExecutionSessionClosedError");
          expect(
            (yield* Effect.flip(secret.pipe(Effect.provideService(ExecutionAdmission, decision))))._tag,
          ).toBe("ExecutionSessionClosedError");
        }
        expect(calls).toEqual(["host", "read"]);
        const again = yield* run(first);
        expect(again.decision).not.toBe(allowed.decision);
        expect(Result.getOrThrow(again.secret).V).toBe("synthetic");
        expect(calls).toEqual(["host", "read", "host"]);
      }).pipe(Effect.provide(resolver)),
    ),
  );
});

test.each(["explicit", "timer"] as const)(
  "scope revocation by %s prevents later handler work",
  async (mode) => {
    const { options, root } = await fixture();
    let calls = 0;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
          const owner = yield* Scope.provide(
            retainExecutionOwner(options, () =>
              Effect.gen(function* () {
                const current = yield* ExecutionAdmission;
                if (!current?.authorizeHost) return yield* Effect.die("missing host decision");
                yield* current.authorizeSecret("FIXTURE");
                yield* current.authorizeHost("host-shell", root);
                calls++;
              }),
            ),
            scope,
          );
          const run = owner.invoke({ name: "fixture" }, undefined);
          const revoke = Scope.close(scope, Exit.void);
          if (mode === "timer") {
            // The synthetic issuer owns this timer. The production policy has no reference TTL.
            const expiry = yield* Effect.forkScoped(Effect.sleep(100).pipe(Effect.andThen(revoke)));
            yield* TestClock.adjust(99);
            expect(yield* Clock.currentTimeMillis).toBe(99);
            yield* run;
            yield* TestClock.adjust(1);
            yield* Fiber.join(expiry);
            expect(yield* Clock.currentTimeMillis).toBe(100);
          } else {
            yield* run;
            yield* revoke;
          }
          expect((yield* Effect.flip(run))._tag).toBe("ExecutionSessionClosedError");
          expect((yield* Effect.flip(owner.observations))._tag).toBe("ExecutionSessionClosedError");
          expect(calls).toBe(1);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  },
);

test("a matching borrowed identifier cannot replace independent source or mount grants", async () => {
  const { options, root } = await fixture();
  const { root: other } = await fixture();
  const policy = { ...options.policy, allowAbsoluteMounts: true, mountRoots: [] };
  await Effect.runPromise(
    Effect.gen(function* () {
      const roots = yield* pinExecutionRoots({ ...options, policy });
      expect(yield* roots.sourceDirectory(root)).toBe(root);
      for (const path of [root, other, "web"])
        expect((yield* Effect.flip(roots.absoluteMountDirectory(path)))._tag).toBe("ExecutionPolicyError");
      for (const path of [other, "web"])
        expect((yield* Effect.flip(roots.sourceDirectory(path)))._tag).toBe("ExecutionPolicyError");
    }),
  );
});

test.each(["same", "different"] as const)(
  "overlapping invocations reject decision replay on %s owners",
  async (mode) => {
    const { options, root } = await fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<NonNullable<Context.Service.Shape<typeof ExecutionAdmission>>>();
          const release = yield* Deferred.make<void>();
          const handle = (role: "first" | "other") =>
            Effect.gen(function* () {
              const own = yield* ExecutionAdmission;
              if (!own?.authorizeHost) return yield* Effect.die("no decision");
              if (role === "first") {
                yield* Deferred.succeed(ready, own);
                yield* Deferred.await(release);
              } else {
                const borrowed = yield* Deferred.await(ready);
                if (!borrowed.authorizeHost) return yield* Effect.die("no host decision");
                expect(own).not.toBe(borrowed);
                expect((yield* Effect.flip(borrowed.authorizeHost("host-shell", root)))._tag).toBe(
                  "ExecutionSessionClosedError",
                );
                expect((yield* Effect.flip(borrowed.authorizeSecret("FIXTURE")))._tag).toBe(
                  "ExecutionSessionClosedError",
                );
              }
              yield* own.authorizeSecret("FIXTURE");
              expect(yield* own.authorizeHost("host-shell", root)).toBe(root);
            });
          const first = yield* retainExecutionOwner(options, handle);
          const other = mode === "same" ? first : yield* retainExecutionOwner(options, handle);
          const fiber = yield* Effect.forkScoped(first.invoke({ name: "first" }, "first"));
          yield* other
            .invoke({ name: "other" }, "other")
            .pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
          yield* Fiber.join(fiber);
        }),
      ),
    );
  },
);
