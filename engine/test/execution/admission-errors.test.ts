import { expect, test } from "bun:test";
import { ExecutionPolicyError, ExecutionSessionClosedError, SecretNotFoundError } from "@lando/sdk/errors";
import type { EnvironmentValueResolverSession } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Option } from "effect";
import { warnAppEventFailure } from "../../src/operations/events.ts";
import { judgeServiceChanges } from "../../src/operations/service-change-judgment.ts";
import { openBuildSecrets } from "../../src/services/build-secrets.ts";
import {
  describeSecrets,
  resolveNeededSecrets,
  unavailableSecrets,
} from "../../src/services/needed-secrets.ts";
import { isEventRuntimeError, isInvocationRefusal } from "../../src/tooling/event-errors.ts";

const service = makeServicePlanFixture({
  environment: {
    FIRST: { _tag: "SecretRef", reference: "FIRST" },
    SECOND: { _tag: "SecretRef", reference: "SECOND" },
  },
});
const plan = makeAppPlanFixture({ services: { [service.name]: service } });
const needs = [{ service, environment: true }];
const preview = (session: EnvironmentValueResolverSession) =>
  describeSecrets(
    session,
    plan,
    { certain: needs, possible: [] },
    { defaultStore: "env", readable: () => true },
  );

const judgment = (session: EnvironmentValueResolverSession) =>
  judgeServiceChanges(
    {
      previewApply: (_, options) =>
        Effect.gen(function* () {
          if (options.resolveSecretFiles === undefined) throw new Error("Expected preview resolver");
          yield* options.resolveSecretFiles(service);
          return {};
        }),
    },
    {
      images: { plan, settled: new Set([service.name]), builds: [] },
      names: [service.name],
      open: {},
      reconcile: true,
      secretFiles: { session },
    },
  );

for (const denial of [
  new ExecutionPolicyError({ message: "Denied.", remediation: "Check policy." }),
  new ExecutionSessionClosedError({ message: "Closed.", remediation: "Open a session." }),
]) {
  test(`${denial._tag} stops resolution, availability, and preview without a second probe`, async () => {
    let calls = 0;
    const read = () =>
      Effect.suspend(() => {
        calls++;
        return Effect.fail(denial);
      });
    const session: EnvironmentValueResolverSession = {
      resolveEnvironment: read,
      resolveSecretFiles: read,
      resolveBuildSecrets: read,
    };
    const operations: Effect.Effect<unknown, unknown>[] = [
      resolveNeededSecrets(session, plan, needs),
      unavailableSecrets(session, plan, needs),
      preview(session),
      judgment(session),
    ];
    for (const operation of operations) {
      calls = 0;
      expect(await Effect.runPromise(Effect.flip(operation))).toBe(denial);
      expect(calls).toBe(1);
    }
  });

  test(`${denial._tag} cannot become an optional hook or post-event warning`, async () => {
    expect(isEventRuntimeError(denial)).toBe(true);
    expect(isInvocationRefusal(denial)).toBe(true);
    expect(await Effect.runPromise(Effect.flip(warnAppEventFailure(plan, "post-start", denial)))).toBe(
      denial,
    );
  });

  test(`${denial._tag} is never added to the build retry list`, async () => {
    const target = makeServicePlanFixture({
      buildSecrets: [
        {
          name: "fixture",
          id: "fixture",
          uid: 0,
          gid: 0,
          mode: 0o444,
          source: { kind: "environment", variable: "FIXTURE" },
        },
      ],
    });
    let reads = 0;
    const session: EnvironmentValueResolverSession = {
      resolveEnvironment: () => Effect.die("Unexpected environment read"),
      resolveSecretFiles: () => Effect.die("Unexpected file read"),
      resolveBuildSecrets: () =>
        Effect.suspend(() => {
          reads++;
          return Effect.fail(denial);
        }),
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const builds = yield* openBuildSecrets(
            Option.some({ openSession: () => Effect.succeed(session) }),
            plan,
          );
          expect(yield* Effect.flip(builds.resolve(plan, target))).toBe(denial);
          expect(yield* builds.unavailable([])).toBeUndefined();
          expect(reads).toBe(1);
          expect(yield* Effect.flip(builds.unavailable([target]))).toBe(denial);
        }),
      ),
    );
  });
}

test("ordinary missing secrets still produce a preview and unknown file facts", async () => {
  const missing = () =>
    Effect.fail(new SecretNotFoundError({ secret: "FIRST", message: "Missing.", remediation: "Set it." }));
  const session = { resolveEnvironment: missing, resolveSecretFiles: missing, resolveBuildSecrets: missing };
  expect((await Effect.runPromise(preview(session))).map(({ status }) => status)).toEqual([
    "missing",
    "missing",
  ]);
  expect(await Effect.runPromise(judgment(session))).toEqual({});
});

test("a missing secret before a denial in the same cause cannot trigger a fallback", async () => {
  const missing = new SecretNotFoundError({ secret: "FIRST", message: "Missing.", remediation: "Set it." });
  const denied = new ExecutionPolicyError({ message: "Denied.", remediation: "Check policy." });
  const mixed = Cause.fromReasons<SecretNotFoundError | ExecutionPolicyError>([
    Cause.makeFailReason(missing),
    Cause.makeFailReason(denied),
  ]);
  let calls = 0;
  const read = () =>
    Effect.suspend(() => {
      calls++;
      return Effect.failCause(mixed);
    });
  const session = { resolveEnvironment: read, resolveSecretFiles: read, resolveBuildSecrets: read };
  const exit = await Effect.runPromiseExit(resolveNeededSecrets(session, plan, needs));
  if (exit._tag !== "Failure") throw new Error("Expected mixed failure");
  expect(exit.cause.reasons).toEqual(mixed.reasons);
  expect(calls).toBe(1);
  expect(await Effect.runPromise(Effect.flip(preview(session)))).toBe(denied);
  expect(calls).toBe(2);
  expect(await Effect.runPromise(Effect.flip(judgment(session)))).toBe(denied);
  expect(calls).toBe(3);
});
