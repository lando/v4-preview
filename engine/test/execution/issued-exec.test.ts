import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { AbsolutePath, type Environment, ServiceName } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  LandofileService,
  RuntimeProviderRegistry,
  SecretStore,
  StreamFrameSink,
} from "@lando/sdk/services";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Redacted, Schema, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { appOperations } from "../../src/app/operations.ts";
import { authorizeService } from "../../src/execution/admission.ts";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import { layer } from "../../src/services/environment-value-resolver.ts";
import { makeIssuedProvider } from "../../src/testing/issued-provider.ts";

// Isolate the receiving side after issuance. Only the retained-open proof can test origin.
test.each([
  "no service",
  "no mutation",
  "owned",
  "other id",
  "root",
  "snapshot",
  "provider",
  "placement",
  "missing",
  "engine",
  "user",
  "command",
  "subscriptions",
  "target swap",
  "container swap",
  "user swap",
  "runtime close",
  "handle close",
  "changed engine",
  "revoked",
  "expired",
  "interrupted",
  "concurrent",
] as const)("issued exec rejects substitution or replay: %s", async (mode) => {
  const root = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "issued-exec-"))));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { applied, registry, provider, counts } = makeIssuedProvider(root);
  const service = applied.services[ServiceName.make("web")];
  if (!service) throw new Error("Missing web fixture");
  const selected = { ...provider };
  const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: root,
    policy: {
      sourceRoots: [root],
      operations: mode === "no service" ? ["host-argv"] : ["service"],
      mutableEnvironments:
        mode === "no mutation"
          ? []
          : mode === "owned"
            ? [{ kind: "owned" }]
            : [{ kind: "borrowed", appId: mode === "other id" ? "other" : applied.id }],
    },
  });
  const target = {
    phase: "applied" as const,
    plan: applied,
    root,
    app: { kind: "user" as const, id: applied.id, root },
  };
  const unexpected = () => Effect.die("unexpected external read");
  const delayed = [
    "runtime close",
    "handle close",
    "changed engine",
    "revoked",
    "expired",
    "interrupted",
    "concurrent",
  ].includes(mode);
  let opens = 0;
  let selections = 0;
  let reads = 0;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* Effect.scope;
        const runtimeScope = yield* Scope.fork(runtime, "sequential");
        const scope = yield* Scope.fork(runtime, "sequential");
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const resolver = yield* EnvironmentValueResolver;
        const context = yield* Layer.build(
          Layer.mergeAll(
            Layer.succeed(StreamFrameSink, { emit: () => Effect.void }),
            Layer.succeed(LandofileService, { discover: unexpected() }),
            Layer.succeed(RuntimeProviderRegistry, {
              ...registry,
              select: () =>
                Effect.sync(() => {
                  selections++;
                  return mode === "provider" ? { ...selected } : selected;
                }),
              readAppliedPlanStrict: () =>
                Effect.sync(() => {
                  reads++;
                  return mode === "placement" ? { ...applied } : mode === "missing" ? undefined : applied;
                }),
            }),
            Layer.succeed(EnvironmentValueResolver, {
              openSession: () =>
                Effect.gen(function* () {
                  opens++;
                  const session = yield* resolver.openSession();
                  return {
                    ...session,
                    resolveEnvironment: (values: Environment) =>
                      session.resolveEnvironment(values).pipe(
                        Effect.tap(() =>
                          Effect.gen(function* () {
                            yield* Deferred.succeed(paused, undefined);
                            if (delayed) yield* Deferred.await(resume);
                          }),
                        ),
                      ),
                  };
                }),
            }),
          ),
        );
        const handle = makeAppHandle(
          target,
          Context.makeUnsafe<AppHandleRuntimeServices>(new Map(context.mapUnsafe)),
          appOperations,
          yield* makeAppLifecycle(scope),
        );
        const issued = {
          handle,
          target,
          runtime: runtimeScope,
          scope,
          provider: selected,
          applied,
          service,
          user: "fixture",
        };
        if (mode === "subscriptions" || mode.endsWith("swap")) {
          // Race the actual subscription decision in isolation, inside one invocation.
          const owner = yield* retainExecutionOwner(
            options,
            () =>
              Effect.gen(function* () {
                const request = { service: "web", user: "fixture", command: ["fixture"] };
                yield* authorizeService({ kind: "handle", handle, target });
                yield* authorizeService({ kind: "app", target, options: request });
                yield* authorizeService({ kind: "provider", target, provider: selected, service });
                yield* authorizeService({ kind: "placement", target, provider: selected, service, applied });
                const derived = { app: applied.id, plan: applied, service: service.name, user: request.user };
                const intent = {
                  kind: "dispatch",
                  provider: selected,
                  service,
                  target: derived,
                  command: request.command,
                } as const;
                const expected = yield* authorizeService({ ...intent, phase: "prepare" });
                if (mode === "user swap") derived.user = "other";
                if (mode === "container swap") Reflect.set(derived, "expectedContainerId", "other");
                const subscribe = Stream.fromEffect(
                  authorizeService(
                    {
                      ...intent,
                      phase: "subscribe",
                      target: mode === "target swap" ? { ...derived } : derived,
                    },
                    expected,
                  ),
                );
                return yield* Effect.all(
                  [0, 1].map(() => Effect.result(Stream.runDrain(subscribe))),
                  { concurrency: 2 },
                );
              }),
            [],
            issued,
          );
          const results = yield* owner.invoke({ name: "race" }, undefined);
          expect(results.filter((result) => result._tag === "Success")).toHaveLength(
            Number(mode === "subscriptions"),
          );
          for (const result of results)
            if (result._tag === "Failure") expect(result.failure._tag).toBe("ExecutionPolicyError");
          expect(counts).toEqual({ dispatch: 0, exits: 0 });
          return;
        }
        const owner = yield* retainExecutionOwner(
          options,
          (reference: string) =>
            handle.exec({
              service: "web",
              user: mode === "user" ? "other" : "fixture",
              command: [mode === "command" ? "other" : "fixture"],
              env: { INPUT: { _tag: "SecretRef", reference } },
            }),
          [{ value: Redacted.make("fixture-protected-value"), expiresAt: 100 }],
          issued,
        );
        if (mode === "root") target.root = AbsolutePath.make(join(root, "other"));
        if (mode === "snapshot") target.plan = { ...applied };
        const replaceEngine = () => {
          selected.engineIdentity = { fingerprint: "other", endpoint: "fixture" };
        };
        if (mode === "engine") replaceEngine();
        const grant = owner.credentials[0];
        if (!grant) return yield* Effect.die("missing fixture grant");
        const run = owner.invoke({ name: "probe" }, grant.reference);
        const first = yield* Effect.forkChild(run);
        if (delayed) {
          yield* Deferred.await(paused);
          if (mode === "runtime close") yield* Scope.close(runtimeScope, Exit.void);
          if (mode === "handle close") yield* Scope.close(scope, Exit.void);
          if (mode === "changed engine") replaceEngine();
          if (mode === "revoked") yield* grant.revoke;
          if (mode === "expired") yield* TestClock.adjust(100);
          if (mode === "interrupted") yield* Fiber.interrupt(first);
          if (mode === "concurrent") expect((yield* Effect.flip(run))._tag).toBe("ExecutionPolicyError");
          yield* Deferred.succeed(resume, undefined);
        }
        if (mode === "concurrent") expect((yield* Fiber.join(first)).exitCode).toBe(7);
        else if (mode === "interrupted") expect(Exit.isFailure(yield* Fiber.await(first))).toBe(true);
        else
          expect((yield* Effect.flip(Fiber.join(first)))._tag).toBe(
            mode.endsWith("close") ? "ExecutionSessionClosedError" : "ExecutionPolicyError",
          );
        expect((yield* Effect.flip(run))._tag).toBe("ExecutionPolicyError");
        const dispatched = Number(mode === "concurrent");
        expect(counts).toEqual({ dispatch: dispatched, exits: dispatched });
        expect(opens).toBe(Number(delayed));
        expect(reads).toBe(Number(delayed || mode === "placement" || mode === "missing"));
        expect(selections).toBe(reads + Number(mode === "provider"));
      }),
    ).pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RedactionService, makeRedactionService()),
              Layer.succeed(SecretStore, {
                id: "fixture",
                get: unexpected,
                has: unexpected,
                list: unexpected(),
              }),
            ),
          ),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  );
});
