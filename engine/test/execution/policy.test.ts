import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { ExecutionPolicyError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ServiceName } from "@lando/sdk/schema";
import { EnvironmentValueResolver, type LogChunk, SecretStore } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Context, Effect, Layer, Result, Stream } from "effect";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { type AppOperations, appOperations } from "../../src/app/operations.ts";
import { ExecutionAdmission, authorizeHost, makeHostDecision } from "../../src/execution/admission.ts";
import { provideRuntime, runtimeServiceContext } from "../../src/runtime/observability.ts";
import { layer as environmentValueResolverLayer } from "../../src/services/environment-value-resolver.ts";

const plan = makeAppPlanFixture({
  id: AppId.make("admission-policy"),
  name: "admission-policy",
  root: AbsolutePath.make("/admission-policy"),
  services: {},
});

const captured = {
  authorizeSecret: () => Effect.die("the captured caller must not authorize a later call"),
};

const makeHandle = Effect.fnUntraced(function* (
  overrides: Partial<AppOperations>,
  runtimeOverrides = Context.empty(),
) {
  const lifecycle = yield* makeAppLifecycle(yield* Effect.scope);
  const runtime = Context.makeUnsafe<AppHandleRuntimeServices>(new Map()).pipe(
    Context.add(ExecutionAdmission, captured),
    Context.merge(runtimeOverrides),
  );
  return makeAppHandle(
    { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } },
    runtime,
    { ...appOperations, ...overrides },
    lifecycle,
  );
});

test("retention drops admission while nested delegation keeps the calling policy and runtime override", async () => {
  const override = Context.Reference<string>("test/admission/override", { defaultValue: () => "default" });
  const runtime = Context.make(override, "retained").pipe(Context.add(ExecutionAdmission, captured));
  const retained = runtimeServiceContext(runtime);
  expect(Context.get(retained, ExecutionAdmission)).toBeUndefined();
  const caller = { authorizeSecret: () => Effect.void };
  const read = Effect.gen(function* () {
    return { admission: yield* ExecutionAdmission, value: yield* override };
  });
  const nested = provideRuntime(provideRuntime(read, runtime), retained);
  const observed = await Effect.runPromise(
    nested.pipe(Effect.provideService(ExecutionAdmission, caller), Effect.provideService(override, "caller")),
  );
  expect(observed.admission).toBe(caller);
  expect(observed.value).toBe("retained");
});

test("captured tooling authorizes warm resolver reads per caller and preserves runtime overrides", async () => {
  const references: string[] = [];
  const storeReads: string[] = [];
  const value = "synthetic-sentinel";
  const heldOverride = Context.Reference<string>("test/admission/tooling-override", {
    defaultValue: () => "default",
  });
  const fixture = environmentValueResolverLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RedactionService, makeRedactionService()),
        Layer.succeed(SecretStore, {
          id: "tooling-fixture",
          get: (reference) =>
            Effect.sync(() => {
              storeReads.push(reference);
              return value;
            }),
          has: () => Effect.die("Tooling must not probe for a secret"),
          list: Effect.die("Tooling must not list secrets"),
        }),
      ),
    ),
  );
  const denied = new ExecutionPolicyError({
    message: "The fixture is denied.",
    remediation: "Use a fixture allowed by this policy.",
  });
  const rejecting = {
    authorizeSecret: (reference: string) =>
      Effect.sync(() => references.push(`denied:${reference}`)).pipe(Effect.andThen(Effect.fail(denied))),
  };
  const allowed = {
    authorizeSecret: (reference: string) =>
      Effect.sync(() => {
        references.push(`allowed:${reference}`);
      }),
  };
  const results = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        const handle = yield* makeHandle(
          {
            runTooling: ({ name, env }) =>
              Effect.gen(function* () {
                yield* Effect.yieldNow;
                const resolved = yield* session.resolveEnvironment(env ?? {});
                return {
                  tool: name,
                  service: "web",
                  exitCode: 0,
                  stdout: `${yield* heldOverride}:${resolved.TOKEN === value}:${resolved.ORIGIN}`,
                };
              }),
          },
          Context.make(heldOverride, "retained"),
        );
        const tooling = handle
          .tooling("fixture-tool", {
            env: { TOKEN: { _tag: "SecretRef", reference: "TOKEN" }, ORIGIN: "invocation" },
          })
          .pipe(Effect.provideService(heldOverride, "caller"));
        const warm = yield* tooling.pipe(Effect.provideService(ExecutionAdmission, allowed));
        expect(warm.stdout).toBe("retained:true:invocation");
        expect(storeReads).toEqual(["TOKEN"]);
        return yield* Effect.all(
          [
            tooling.pipe(Effect.provideService(ExecutionAdmission, rejecting), Effect.result),
            tooling.pipe(Effect.provideService(ExecutionAdmission, allowed), Effect.result),
            tooling.pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
      }),
    ).pipe(Effect.provide(fixture)),
  );
  const [rejected, authorized, legacy] = results;
  const failure = Result.getOrThrow(Result.flip(rejected));
  expect(failure).toBe(denied);
  for (const result of [authorized, legacy]) {
    expect(Result.getOrThrow(result).stdout).toBe("retained:true:invocation");
  }
  expect(references.sort()).toEqual(["allowed:TOKEN", "allowed:TOKEN", "denied:TOKEN"]);
  expect(storeReads).toEqual(["TOKEN"]);
});

test("concurrent tooling calls on one handle pass their own admission to a synthetic receiver", async () => {
  const references: string[] = [];
  const denied = new ExecutionPolicyError({
    message: "The fixture is denied.",
    remediation: "Use a fixture allowed by this policy.",
  });
  let cacheReads = 0;
  const caller = {
    authorizeSecret: (reference: string) =>
      Effect.sync(() => references.push(reference)).pipe(Effect.andThen(Effect.fail(denied))),
  };
  const allowed = {
    authorizeSecret: (reference: string) =>
      Effect.sync(() => {
        references.push(`allowed:${reference}`);
      }),
  };
  const seenFailures: unknown[] = [];
  const results = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* makeHandle({
          runTooling: () =>
            Effect.gen(function* () {
              yield* Effect.yieldNow;
              const admission = yield* ExecutionAdmission;
              const result = yield* Effect.result(admission?.authorizeSecret("fixture") ?? Effect.void);
              if (Result.isFailure(result)) seenFailures.push(result.failure);
              else cacheReads += 1;
              return {
                tool: "fixture-tool",
                service: "web",
                exitCode: Result.isFailure(result) ? 1 : 0,
              };
            }),
        });
        return yield* Effect.all(
          [
            handle.tooling("fixture-tool").pipe(Effect.provideService(ExecutionAdmission, caller)),
            handle.tooling("fixture-tool").pipe(Effect.provideService(ExecutionAdmission, allowed)),
            handle.tooling("fixture-tool"),
          ],
          { concurrency: "unbounded" },
        );
      }),
    ),
  );
  expect(results.map(({ exitCode }) => exitCode)).toEqual([1, 0, 0]);
  expect(references.sort()).toEqual(["allowed:fixture", "fixture"]);
  expect(seenFailures).toEqual([denied]);
  expect(cacheReads).toBe(2);
});

test("logs use the consuming caller's admission on stream pull and finalization", async () => {
  const caller = { authorizeSecret: () => Effect.void };
  const observed: { phase: string; admission: unknown }[] = [];
  const record = (phase: string) =>
    Effect.gen(function* () {
      const admission = yield* ExecutionAdmission;
      observed.push({ phase, admission });
    });
  const line: LogChunk = { service: ServiceName.make("web"), stream: "stdout", line: "fixture" };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* makeHandle({
          logsApp: () =>
            Stream.concat(Stream.fromEffect(record("pull").pipe(Effect.as(line))), Stream.never).pipe(
              Stream.ensuring(record("finalize")),
            ),
        });
        const logs = Stream.take(handle.logs(), 1);
        yield* Stream.runDrain(logs).pipe(Effect.provideService(ExecutionAdmission, caller));
        yield* Stream.runDrain(logs);
      }),
    ),
  );
  expect(observed).toEqual([
    { phase: "pull", admission: caller },
    { phase: "finalize", admission: caller },
    { phase: "pull", admission: undefined },
    { phase: "finalize", admission: undefined },
  ]);
});

test("captured tooling delegates each host decision to its caller", async () => {
  const cwd = process.platform === "win32" ? "C:/fixture" : "/fixture";
  const dispatched: string[] = [];
  const failures: unknown[] = [];
  const caller = (operations: readonly ("host-argv" | "host-shell")[]) => ({
    authorizeSecret: () => Effect.void,
    authorizeHost: makeHostDecision(operations, Effect.void, Effect.succeed),
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* makeHandle({
          runTooling: () =>
            Effect.gen(function* () {
              // Inspect the typed decision inside the synthetic receiver. Raw App errors
              // cannot yet carry admission failures to the caller.
              const result = yield* Effect.result(authorizeHost("host-shell", cwd));
              if (Result.isFailure(result)) failures.push(result.failure);
              else dispatched.push(result.success);
              return { tool: "probe", service: "web", exitCode: Result.isFailure(result) ? 1 : 0 };
            }),
        });
        const invoke = handle.tooling("probe");
        yield* invoke.pipe(Effect.provideService(ExecutionAdmission, caller(["host-argv"])));
        expect(dispatched).toEqual([]);
        yield* invoke.pipe(Effect.provideService(ExecutionAdmission, caller(["host-shell"])));
        yield* invoke;
      }),
    ),
  );
  expect(failures).toHaveLength(1);
  expect(failures[0]).toBeInstanceOf(ExecutionPolicyError);
  expect(dispatched).toEqual([cwd, cwd]);
});
