import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { PortablePath, ServiceName } from "@lando/sdk/schema";
import { EnvironmentValueResolver, SecretStore } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { ExecutionAdmission } from "../../src/execution/admission.ts";
import { preflightEnvironment } from "../../src/execution/environment-preflight.ts";
import { admittedShellRun } from "../../src/execution/shell-receiver.ts";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import { layer } from "../../src/services/environment-value-resolver.ts";

const fixture = async (pause = Effect.void) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lifetime-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: root,
    policy: { sourceRoots: [root], operations: ["host-shell"] },
  });
  const redaction = makeRedactionService();
  let registrations = 0;
  const resolver = layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RedactionService, {
          ...redaction,
          registerValues: (values, settings) =>
            Effect.gen(function* () {
              registrations++;
              yield* redaction.registerValues(values, settings);
              yield* pause;
            }),
        }),
        Layer.succeed(SecretStore, {
          id: "fixture",
          get: () => Effect.die("unexpected store lookup"),
          has: () => Effect.die("unexpected store check"),
          list: Effect.die("unexpected enumeration"),
        }),
      ),
    ),
  );
  return { root, options, redaction, registrations: () => registrations, resolver };
};
const environment = (reference: string) => ({ VALUE: { _tag: "SecretRef", reference } }) as const;
const seed = (name: string, expiresAt = 200) => ({ value: Redacted.make(name), expiresAt });
const metadata = { name: "fixture" };

test("only the issuing live invocation resolves exact grants through a shared resolver", async () => {
  const h = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        const resolve = (ref: string) => session.resolveEnvironment(environment(ref));
        const handle = (ref: string) =>
          Effect.gen(function* () {
            const decision = yield* ExecutionAdmission;
            if (!decision) return yield* Effect.die("missing admission");
            const result = yield* resolve(ref);
            return { decision, result };
          });
        const scope = yield* Scope.make();
        for (const invalid of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
          const rejected = retainExecutionOwner(h.options, handle, [seed("invalid", invalid)]);
          expect((yield* Effect.flip(rejected))._tag).toBe("ExecutionPolicyError");
        }
        const initial = seed("synthetic-A", 100);
        const seeds = [initial, seed("synthetic-B"), seed("synthetic-C")];
        const open = retainExecutionOwner(h.options, handle, seeds);
        initial.expiresAt = 999;
        const a = yield* Scope.provide(open, scope);
        const b = yield* open;
        const [first, second, third] = a.credentials;
        const [other, , sibling] = b.credentials;
        if (!first || !second || !third || !other || !sibling) return yield* Effect.die("missing grants");
        expect(first.reference).not.toBe(other.reference);
        const invoke = (ref: string) => a.invoke(metadata, ref);
        const cold = yield* invoke(first.reference);
        expect(cold.result.VALUE).toBe("synthetic-A");
        expect((yield* h.redaction.forProfile("secrets")).redactString("synthetic-A")).not.toContain(
          "synthetic-A",
        );
        const before = h.registrations();
        const replay = resolve(first.reference).pipe(
          Effect.provideService(ExecutionAdmission, cold.decision),
        );
        expect((yield* Effect.flip(replay))._tag).toBe("ExecutionSessionClosedError");
        expect((yield* Effect.flip(resolve(first.reference)))._tag).toBe("ExecutionPolicyError");
        const forged = { ...cold.decision, authorizeSecret: () => Effect.void };
        expect(
          (yield* Effect.flip(
            resolve(first.reference).pipe(Effect.provideService(ExecutionAdmission, forged)),
          ))._tag,
        ).toBe("ExecutionPolicyError");
        expect((yield* Effect.flip(b.invoke(metadata, first.reference)))._tag).toBe("ExecutionPolicyError");
        expect((yield* Effect.flip(invoke(`${first.reference}?x=y`)))._tag).toBe("ExecutionPolicyError");
        expect(h.registrations()).toBe(before);
        yield* TestClock.adjust(99);
        expect((yield* invoke(first.reference)).result).toEqual(cold.result);
        yield* TestClock.adjust(1);
        expect((yield* Effect.flip(invoke(first.reference)))._tag).toBe("ExecutionPolicyError");
        expect((yield* invoke(second.reference)).result.VALUE).toBe("synthetic-B");
        yield* second.revoke;
        expect((yield* Effect.flip(invoke(second.reference)))._tag).toBe("ExecutionPolicyError");
        expect((yield* invoke(third.reference)).result.VALUE).toBe("synthetic-C");
        yield* Scope.close(scope, Exit.void);
        expect((yield* Effect.flip(replay))._tag).toBe("ExecutionSessionClosedError");
        expect((yield* Effect.flip(invoke(third.reference)))._tag).toBe("ExecutionSessionClosedError");
        expect((yield* b.invoke(metadata, sibling.reference)).result.VALUE).toBe("synthetic-C");
      }),
    ).pipe(Effect.provide(h.resolver), Effect.provide(TestClock.layer())),
  );
});

test.each(["preflight", "lookup", "dispatch", "completion"] as const)(
  "revocation during %s withholds stale values",
  async (phase) => {
    const reached = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const pause = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)));
    const h = await fixture(phase === "lookup" ? pause : Effect.void);
    let deliveries = 0;
    let calls = 0;
    const shell = admittedShellRun({
      run: () => {
        calls++;
        return Effect.as(phase === "completion" ? pause : Effect.void, {
          exitCode: 0,
          stdout: "",
          stderr: "",
        });
      },
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* (yield* EnvironmentValueResolver).openSession();
          const owner = yield* retainExecutionOwner(
            h.options,
            (reference: string) =>
              Effect.gen(function* () {
                const env = environment(reference);
                if (phase === "preflight") yield* pause;
                yield* preflightEnvironment(env);
                yield* session.resolveEnvironment(env);
                deliveries++;
                if (phase === "dispatch") yield* pause;
                yield* shell("inert", { cwd: h.root });
              }),
            [seed("synthetic")],
          );
          const [grant] = owner.credentials;
          if (!grant) return yield* Effect.die("missing grant");
          const run = owner.invoke(metadata, grant.reference);
          const pending = yield* Effect.forkScoped(Effect.flip(run));
          yield* Deferred.await(reached);
          yield* grant.revoke;
          yield* Deferred.succeed(release, undefined);
          const failure = yield* Fiber.join(pending);
          expect(failure._tag).toBe("ExecutionPolicyError");
          if (phase === "completion") {
            expect(failure.message).toContain("operation completed");
            expect((yield* owner.observations).records[0]?.outcome).toBe("succeeded");
          }
          const registrations = h.registrations();
          expect((yield* Effect.flip(run))._tag).toBe("ExecutionPolicyError");
          expect(h.registrations()).toBe(registrations);
          if (phase === "preflight") expect(registrations).toBe(0);
          expect(deliveries).toBe(phase === "dispatch" || phase === "completion" ? 1 : 0);
          expect(calls).toBe(phase === "completion" ? 1 : 0);
        }),
      ).pipe(Effect.provide(h.resolver), Effect.provide(TestClock.layer())),
    );
  },
);

test.each(["environment", "file", "build"] as const)(
  "mixed bound text checks both grants for %s",
  async (target) => {
    const h = await fixture();
    const plan = makeAppPlanFixture();
    const name = ServiceName.make("web");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* (yield* EnvironmentValueResolver).openSession();
          const owner = yield* retainExecutionOwner(
            h.options,
            ([a, b]: readonly [string, string]) =>
              Effect.gen(function* () {
                const value = {
                  _tag: "BoundText",
                  parts: [
                    { reference: a, encoding: "raw" },
                    ":",
                    { reference: b, encoding: "uri-component" },
                  ],
                } as const;
                if (target === "environment")
                  return (yield* session.resolveEnvironment({ VALUE: value })).VALUE;
                const source = { kind: "value", value } as const;
                const spec = { name: "fixture", mode: 0o400, uid: 0, gid: 0, source };
                const [file] =
                  target === "file"
                    ? yield* session.resolveSecretFiles(plan, {
                        name,
                        secretFiles: [{ ...spec, target: PortablePath.make("/run/secrets/fixture") }],
                      })
                    : yield* session.resolveBuildSecrets(plan, {
                        name,
                        buildSecrets: [{ ...spec, id: "fixture" }],
                      });
                return file && new TextDecoder().decode(Redacted.value(file.content));
              }),
            [seed("fake-one"), seed("fake/two")],
          );
          const [a, b] = owner.credentials;
          if (!a || !b) return yield* Effect.die("missing grants");
          const run = owner.invoke(metadata, [a.reference, b.reference]);
          expect(yield* run).toBe("fake-one:fake%2Ftwo");
          yield* a.revoke;
          expect((yield* Effect.flip(run))._tag).toBe("ExecutionPolicyError");
        }),
      ).pipe(Effect.provide(h.resolver), Effect.provide(TestClock.layer())),
    );
  },
);
