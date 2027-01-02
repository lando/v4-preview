import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { EnvironmentValueResolver, SecretStore } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { ExecutionAdmission, authorizeHost, preflightHost } from "../../src/execution/admission.ts";
import { execServiceCommand } from "../../src/operations/exec.ts";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import { provideRuntime } from "../../src/runtime/observability.ts";
import { layer as resolverLayer } from "../../src/services/environment-value-resolver.ts";

const setup = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "invocation-probe-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: root,
    policy: { operations: ["host-argv"], sourceRoots: [root], secretReferences: ["FIXTURE"] },
  });
  return { root, options };
};
const parent = { authorizeSecret: () => Effect.die("unexpected") };
test("invoke uses the pinned operations and expires its decision before owner release", async () => {
  const { root, options } = await setup();
  const stale = Context.make(ExecutionAdmission, parent);
  const handle = () =>
    provideRuntime(
      Effect.gen(function* () {
        const current = yield* ExecutionAdmission;
        if (!current?.authorizeHost) return yield* Effect.die("missing decision");
        expect(yield* authorizeHost("host-argv", root)).toBe(root);
        expect((yield* Effect.flip(preflightHost("host-shell")))._tag).toBe("ExecutionPolicyError");
        expect((yield* Effect.flip(authorizeHost("host-argv", tmpdir())))._tag).toBe("ExecutionPolicyError");
        yield* current.authorizeSecret("FIXTURE");
        expect((yield* Effect.flip(current.authorizeSecret("synthetic")))._tag).toBe("ExecutionPolicyError");
        return current.authorizeHost("host-argv", root);
      }),
      stale,
    );
  const pending = retainExecutionOwner(options, handle);
  expect(Reflect.set(options.policy.secretReferences, 0, "synthetic")).toBe(true);
  expect(Reflect.set(options.policy.operations, 1, "host-shell")).toBe(true);
  expect(options.policy.operations).toContain("host-shell");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* pending;
        for (let i = 0; i < 2; i++) {
          const decision = yield* owner.invoke({ name: "probe" }, undefined);
          expect((yield* Effect.flip(decision))._tag).toBe("ExecutionSessionClosedError");
        }
      }),
    ),
  );
});
test("unverified nested owner and invocation refuse before any handler", async () => {
  const { options } = await setup();
  let calls = 0;
  const nested = retainExecutionOwner(options, () => Effect.sync(() => calls++));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        expect(
          (yield* Effect.flip(nested.pipe(Effect.provideService(ExecutionAdmission, parent))))._tag,
        ).toBe("ExecutionPolicyError");
        const owner = yield* nested;
        expect(
          (yield* Effect.flip(
            owner
              .invoke({ name: "probe" }, undefined)
              .pipe(Effect.provideService(ExecutionAdmission, parent)),
          ))._tag,
        ).toBe("ExecutionPolicyError");
        expect(calls).toBe(0);
      }),
    ),
  );
});

test.each(["request", "policy"])("unsupported %s deadline refuses before invoking", async (where) => {
  const { options } = await setup();
  const restricted =
    where === "request"
      ? { ...options, deadlineMs: 1000 }
      : { ...options, policy: { ...options.policy, deadlineMs: 1000 } };
  const failure = await Effect.runPromise(
    Effect.scoped(Effect.flip(retainExecutionOwner(restricted, () => Effect.die("unexpected")))),
  );
  expect(failure._tag).toBe("ExecutionPolicyError");
});

test("actual nested invocation refuses and captures expire when scope starts releasing", async () => {
  const { options, root } = await setup();
  const trace: string[] = [];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* retainExecutionOwner(options, () => Effect.sync(() => trace.push("dispatched")));
        const parentOwner = yield* retainExecutionOwner(options, () =>
          Effect.gen(function* () {
            const current = yield* ExecutionAdmission;
            if (!current?.authorizeHost) return yield* Effect.die("missing decision");
            const decision = current.authorizeHost("host-argv", root);
            yield* Effect.addFinalizer(() =>
              Effect.result(decision).pipe(
                Effect.tap((result) =>
                  Effect.sync(() => trace.push(result._tag === "Failure" ? result.failure._tag : "allowed")),
                ),
              ),
            );
            trace.push((yield* Effect.flip(child.invoke({ name: "nested" }, undefined)))._tag);
          }),
        );
        yield* parentOwner.invoke({ name: "outer" }, undefined);
      }),
    ),
  );
  expect(trace).toEqual(["ExecutionPolicyError", "ExecutionSessionClosedError"]);
});

test.each(["host-only", "service only", "borrowed id", "owned"] as const)(
  "owner with %s and no verified binding cannot open a resolver",
  async (mode) => {
    const { root } = await setup();
    const raw = makeServicePlanFixture({
      name: ServiceName.make("web"),
      type: "node",
      provider: ProviderId.make("test"),
    });
    const plan = makeAppPlanFixture({ id: AppId.make("synthetic"), services: { [raw.name]: raw } });
    const service = plan.services[raw.name];
    if (!service) throw new Error("Missing fixture service");
    const target = { app: plan.id, service: service.name, plan };
    const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
      workspaceRoot: root,
      policy: {
        operations: mode === "host-only" ? ["host-argv", "host-shell"] : ["service"],
        sourceRoots: [root],
        mountRoots: [root],
        allowAbsoluteMounts: true,
        mutableEnvironments:
          mode === "borrowed id"
            ? [{ kind: "borrowed", appId: target.app }]
            : mode === "owned"
              ? [{ kind: "owned" }]
              : [],
      },
    });
    const run = () =>
      execServiceCommand(
        {
          target,
          service,
          provider: {
            ...TestRuntimeProvider,
            execStream: () => {
              throw Error("unexpected dispatch");
            },
          },
          options: { command: ["fixture"] },
        },
        Option.none(),
      ).pipe(
        Effect.provideService(EnvironmentValueResolver, {
          openSession: () => Effect.die("unexpected resolver"),
        }),
      );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const owner = yield* retainExecutionOwner(options, run);
          expect((yield* Effect.flip(owner.invoke({ name: "service" }, undefined)))._tag).toBe(
            "ExecutionPolicyError",
          );
        }),
      ),
    );
  },
);

test("a warm resolver uses each owner's immutable reference grant before reading cached data", async () => {
  const { options } = await setup();
  const reads: string[] = [];
  const resolver = resolverLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RedactionService, makeRedactionService()),
        Layer.succeed(SecretStore, {
          id: "fixture",
          get: (reference) =>
            Effect.sync(() => {
              reads.push(reference);
              return "fixture-value";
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
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        const handle = () =>
          session.resolveEnvironment({ VALUE: { _tag: "SecretRef", reference: "FIXTURE" } });
        const first = yield* retainExecutionOwner(options, handle);
        const other = yield* retainExecutionOwner(
          { ...options, policy: { ...options.policy, secretReferences: [] } },
          handle,
        );
        expect((yield* first.invoke({ name: "first" }, undefined)).VALUE).toBe("fixture-value");
        expect((yield* Effect.flip(other.invoke({ name: "other" }, undefined)))._tag).toBe(
          "ExecutionPolicyError",
        );
        expect((yield* first.invoke({ name: "again" }, undefined)).VALUE).toBe("fixture-value");
        expect(reads).toEqual(["FIXTURE"]);
      }).pipe(Effect.provide(resolver)),
    ),
  );
});

test.each(["captureBytes", "artifactBytes", "sessionArtifactBytes"] as const)(
  "unsupported %s restrictions refuse at open",
  async (key) => {
    const { options } = await setup();
    for (const restricted of [
      { ...options, [key]: 0 },
      { ...options, [key]: options.policy[key] + 1 },
      { ...options, policy: { ...options.policy, [key]: 0 } },
    ]) {
      const failure = await Effect.runPromise(
        Effect.scoped(Effect.flip(retainExecutionOwner(restricted, () => Effect.die("unexpected")))),
      );
      expect(failure._tag).toBe("ExecutionPolicyError");
    }
  },
);

test("an exact session reference cannot prove custody without the owning store", async () => {
  const { options } = await setup();
  const unverified = Schema.decodeUnknownSync(ExecutionSessionOptions)({
    ...options,
    policy: { ...options.policy, secretReferences: ["lando-session://synthetic/item"] },
  });
  const failure = await Effect.runPromise(
    Effect.scoped(Effect.flip(retainExecutionOwner(unverified, () => Effect.die("unexpected")))),
  );
  expect(failure._tag).toBe("ExecutionPolicyError");
});
