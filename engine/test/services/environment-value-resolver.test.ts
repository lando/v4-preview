import { expect, test } from "bun:test";
import { RedactionService, makeRedactionOwner, makeRedactionService } from "@lando/redaction/service";
import { ExecutionPolicyError, ExecutionSessionClosedError, SecretNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type BoundText,
  type Environment,
  PortablePath,
  ServiceName,
  encodeUriComponent,
} from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  HostEnvironment,
  SecretStore,
  type SecretStoreShape,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Redacted, Result } from "effect";
import { ExecutionAdmission } from "../../src/execution/admission.ts";
import { layer } from "../../src/services/environment-value-resolver.ts";
import { describeSecrets, unavailableSecrets } from "../../src/services/needed-secrets.ts";

const harness = () => {
  const calls: string[] = [];
  const raw = "canary:@/ ü";
  const store: SecretStoreShape = {
    id: "test",
    get: (reference) =>
      Effect.sync(() => calls.push(reference)).pipe(
        Effect.flatMap(() =>
          reference === "TOKEN"
            ? Effect.succeed(raw)
            : Effect.fail(
                new SecretNotFoundError({
                  message: "Missing secret.",
                  secret: reference,
                  remediation: "Seed this reference.",
                }),
              ),
        ),
      ),
    has: () => Effect.succeed(true),
    list: Effect.die("Observation must never enumerate the store"),
  };
  const redaction = makeRedactionService();
  return {
    calls,
    raw,
    redaction,
    layer: layer.pipe(
      Layer.provide(
        Layer.mergeAll(Layer.succeed(SecretStore, store), Layer.succeed(RedactionService, redaction)),
      ),
    ),
  };
};

test("coalesces concurrent references and registers raw, encoded and composite values before return", async () => {
  // Given
  const h = harness();
  const environment: Environment = {
    RAW: { _tag: "SecretRef", reference: "TOKEN" },
    URI: {
      _tag: "BoundText",
      parts: ["postgres://", { reference: "TOKEN", encoding: "uri-component" }, "/db"],
    },
    LITERAL: "${secret:TOKEN}",
  };
  const redactor = await Effect.runPromise(h.redaction.forProfile("secrets"));
  // When
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        return yield* Effect.all(
          [session.resolveEnvironment(environment), session.resolveEnvironment(environment)],
          { concurrency: "unbounded" },
        );
      }),
    ).pipe(Effect.provide(h.layer)),
  );
  // Then
  expect(h.calls).toEqual(["TOKEN"]);
  expect(result[0]).toEqual({
    RAW: h.raw,
    URI: `postgres://${encodeUriComponent(h.raw)}/db`,
    LITERAL: "${secret:TOKEN}",
  });
  expect(redactor.redactString(`${h.raw} ${encodeUriComponent(h.raw)} ${result[0]?.URI}`)).not.toContain(
    "canary",
  );
});

test("opens a fresh lookup lifetime for each operation", async () => {
  // Given
  const h = harness();
  const operation = Effect.scoped(
    Effect.gen(function* () {
      const session = yield* (yield* EnvironmentValueResolver).openSession();
      return yield* session.resolveEnvironment({ TOKEN: { _tag: "SecretRef", reference: "TOKEN" } });
    }),
  );
  // When
  await Effect.runPromise(Effect.all([operation, operation]).pipe(Effect.provide(h.layer)));
  // Then
  expect(h.calls).toEqual(["TOKEN", "TOKEN"]);
});

const admissionCases = [
  ["environment", "reference"],
  ["environment", "bound text"],
  ["runtime file", "reference"],
  ["runtime file", "bound text"],
  ["build secret", "reference"],
  ["build secret", "bound text"],
] as const;

test.each(admissionCases)("%s %s checks admission before cold lookup or warm reuse", async (target, form) => {
  const h = harness();
  const denied = new ExecutionPolicyError({
    message: "Fixture policy denial.",
    remediation: "Use an allowed fixture reference.",
  });
  const closed = new ExecutionSessionClosedError({
    message: "Fixture session closed.",
    remediation: "Open another fixture session.",
  });
  const reference = "TOKEN";
  const boundText: BoundText = {
    _tag: "BoundText",
    parts: ["fixture:", { reference, encoding: "uri-component" }],
  };
  const value = form === "reference" ? { _tag: "SecretRef" as const, reference } : boundText;
  const expected = form === "reference" ? h.raw : `fixture:${encodeUriComponent(h.raw)}`;
  const plan = makeAppPlanFixture();
  const name = ServiceName.make("web");
  const fixture = { name: "fixture", mode: 0o400, uid: 0, gid: 0, source: { kind: "value" as const, value } };
  const checked: string[] = [];
  const redactor = await Effect.runPromise(h.redaction.forProfile("secrets"));

  const results = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        const resolveText = Effect.gen(function* () {
          if (target === "environment") {
            const { VALUE } = yield* session.resolveEnvironment({ VALUE: value });
            return VALUE;
          }
          const files =
            target === "runtime file"
              ? yield* session.resolveSecretFiles(plan, {
                  name,
                  secretFiles: [{ ...fixture, target: PortablePath.make("/run/secrets/fixture") }],
                })
              : yield* session.resolveBuildSecrets(plan, {
                  name,
                  buildSecrets: [{ ...fixture, id: "fixture" }],
                });
          expect(files).toHaveLength(1);
          const file = files[0];
          return file ? new TextDecoder().decode(Redacted.value(file.content)) : undefined;
        });
        const allow = resolveText.pipe(
          Effect.provideService(ExecutionAdmission, {
            authorizeSecret: (id) =>
              Effect.sync(() => {
                checked.push(id);
              }),
          }),
        );
        const refuse = (failure: ExecutionPolicyError | ExecutionSessionClosedError) =>
          resolveText.pipe(
            Effect.provideService(ExecutionAdmission, { authorizeSecret: () => Effect.fail(failure) }),
            Effect.result,
          );

        const cold = yield* refuse(denied);
        expect(h.calls).toEqual([]);
        expect(redactor.redactString(h.raw)).toBe(h.raw);
        const admitted = yield* allow;
        const [warm, expired, reused] = yield* Effect.all([refuse(denied), refuse(closed), allow], {
          concurrency: "unbounded",
        });
        return { cold, admitted, warm, expired, reused };
      }),
    ).pipe(Effect.provide(h.layer)),
  );

  for (const [result, failure] of [
    [results.cold, denied],
    [results.warm, denied],
    [results.expired, closed],
  ] as const) {
    expect(Result.getOrThrow(Result.flip(result))).toBe(failure);
  }
  expect(results.admitted).toBe(expected);
  expect(results.reused).toBe(expected);
  expect(checked).toEqual([reference, reference]);
  expect(h.calls).toEqual([reference]);
  expect(redactor.redactString(h.raw)).toBe("[redacted]");
  expect(redactor.redactString(encodeUriComponent(h.raw))).toBe("[redacted]");
});

test("enforces the byte budget after dynamic resolution without exposing resolved bytes", async () => {
  // Given
  const h = harness();
  // When
  const error = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        return yield* session.resolveEnvironment({
          BIG: { _tag: "BoundText", parts: ["x".repeat(1_048_576), { reference: "TOKEN", encoding: "raw" }] },
        });
      }),
    ).pipe(Effect.flip, Effect.provide(h.layer)),
  );
  // Then
  expect(error._tag).toBe("EnvironmentValueResolutionError");
  expect(JSON.stringify(error)).not.toContain(h.raw);
});

test("fresh operations reread only the requested id while previous masks survive until runtime disposal", async () => {
  // Given
  const owner = makeRedactionOwner();
  const reads: string[] = [];
  const store = SecretStore.of({
    id: "rotating",
    get: (reference) =>
      Effect.sync(() => {
        reads.push(reference);
        return reads.length === 1 ? "operation-one-canary" : "operation-two-canary";
      }),
    has: () => Effect.die("No existence probing"),
    list: Effect.die("No enumeration"),
  });
  const runtime = layer.pipe(
    Layer.provide(
      Layer.mergeAll(Layer.succeed(SecretStore, store), Layer.succeed(RedactionService, owner.service)),
    ),
  );
  const retained = await Effect.runPromise(owner.service.forProfile("secrets"));
  const operation = Effect.scoped(
    Effect.gen(function* () {
      const session = yield* (yield* EnvironmentValueResolver).openSession();
      return yield* Effect.all(
        [
          session.resolveEnvironment({ VALUE: { _tag: "SecretRef", reference: "only-this-id" } }),
          session.resolveEnvironment({ VALUE: { _tag: "SecretRef", reference: "only-this-id" } }),
        ],
        { concurrency: "unbounded" },
      );
    }),
  );
  try {
    // When
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* operation;
        const second = yield* operation;
        return [first, second];
      }).pipe(Effect.provide(runtime)),
    );
    // Then
    expect(reads).toEqual(["only-this-id", "only-this-id"]);
    expect(results[0]?.[0]?.VALUE).toBe("operation-one-canary");
    expect(results[1]?.[0]?.VALUE).toBe("operation-two-canary");
    expect(retained.redactString("operation-one-canary operation-two-canary")).toBe("[redacted] [redacted]");
  } finally {
    owner.dispose();
  }
  expect(retained.redactString("operation-one-canary operation-two-canary")).toBe(
    "operation-one-canary operation-two-canary",
  );
});

test("bound text checks each reference and stops at the first denial", async () => {
  const h = harness();
  const checked: string[] = [];
  const denied = new ExecutionPolicyError({
    message: "Fixture refusal.",
    remediation: "Use an allowed fixture.",
  });
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        return yield* session.resolveEnvironment({
          VALUE: {
            _tag: "BoundText",
            parts: [
              { reference: "TOKEN", encoding: "raw" },
              { reference: "DENIED", encoding: "uri-component" },
              { reference: "AFTER", encoding: "raw" },
            ],
          },
        });
      }),
    ).pipe(
      Effect.provide(h.layer),
      Effect.provideService(ExecutionAdmission, {
        authorizeSecret: (id) => {
          checked.push(id);
          return id === "DENIED" ? Effect.fail(denied) : Effect.void;
        },
      }),
      Effect.result,
    ),
  );
  expect(Result.getOrThrow(Result.flip(result))).toBe(denied);
  expect(checked).toEqual(["TOKEN", "DENIED"]);
  expect(h.calls).toEqual(["TOKEN"]);
});

test.each(["aggregate", "preview"] as const)(
  "%s stops on admission failure before another lookup",
  async (mode) => {
    const h = harness();
    const plan = makeAppPlanFixture();
    const service = makeServicePlanFixture({
      environment: {
        FIRST: { _tag: "SecretRef", reference: "MISSING" },
        NEXT: { _tag: "SecretRef", reference: "DENIED" },
        LAST: { _tag: "SecretRef", reference: "AFTER" },
      },
    });
    const needs = [{ service, environment: true }];
    const denied = new ExecutionPolicyError({
      message: "Fixture refusal.",
      remediation: "Use an allowed fixture.",
    });
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* (yield* EnvironmentValueResolver).openSession();
          if (mode === "aggregate") return yield* unavailableSecrets(session, plan, needs);
          return yield* describeSecrets(
            session,
            plan,
            { certain: needs, possible: [] },
            { defaultStore: "test", readable: () => true },
          );
        }),
      ).pipe(
        Effect.provide(h.layer),
        Effect.provideService(ExecutionAdmission, {
          authorizeSecret: (id) => (id === "DENIED" ? Effect.fail(denied) : Effect.void),
        }),
        Effect.result,
      ),
    );
    expect(h.calls).toEqual(["MISSING"]);
    expect(Result.getOrThrow(Result.flip(result))).toBe(denied);
  },
);

test.each(["file", "environment"] as const)(
  "admission refuses a host %s before resolving any secret in the batch",
  async (kind) => {
    const h = harness();
    const plan = makeAppPlanFixture();
    let reads = 0;
    const host = {
      get FIXTURE() {
        reads++;
        return "synthetic";
      },
    };
    const grants = [
      { kind: "value" as const, value: { _tag: "SecretRef" as const, reference: "TOKEN" } },
      kind === "file" ? { kind, path: AbsolutePath.make("/fixture/unused") } : { kind, variable: "FIXTURE" },
    ].map((source, index) => ({
      source,
      name: `fixture${index}`,
      mode: 0o400,
      uid: 0,
      gid: 0,
      id: `fixture${index}`,
      target: PortablePath.make(`/run/secrets/fixture${index}`),
    }));
    const service = { name: ServiceName.make("web"), secretFiles: grants, buildSecrets: grants };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* (yield* EnvironmentValueResolver).openSession();
          const admission = { authorizeSecret: () => Effect.void };
          const runtime = yield* session
            .resolveSecretFiles(plan, service)
            .pipe(Effect.provideService(ExecutionAdmission, admission), Effect.result);
          const build = yield* session
            .resolveBuildSecrets(plan, service)
            .pipe(Effect.provideService(ExecutionAdmission, admission), Effect.result);
          expect(h.calls).toEqual([]);
          expect(reads).toBe(0);
          expect(Result.getOrThrow(Result.flip(runtime))).toBeInstanceOf(ExecutionPolicyError);
          expect(Result.getOrThrow(Result.flip(build))).toBeInstanceOf(ExecutionPolicyError);
          if (kind === "environment") {
            expect(yield* session.resolveSecretFiles(plan, service)).toHaveLength(2);
            expect(reads).toBe(1);
          }
        }).pipe(Effect.provide(h.layer), Effect.provideService(HostEnvironment, host)),
      ),
    );
  },
);
