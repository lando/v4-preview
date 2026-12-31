import { expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { FailureRoleAnnotation, failureOutcomeFromCause, orDieWithRole } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Cause, Context, Effect, Exit, Stream } from "effect";
import { withProviderErrorRedaction } from "../../src/providers/error-policy.ts";
import { plan, target } from "./fixtures/error-registry.ts";

test.each(["effect", "stream", "availability"] as const)(
  "provider %s redaction preserves every reason and its annotations",
  async (mode) => {
    const secret = "provider-cause-annotation-canary";
    const debugCause = { private: secret };
    const error = new ProviderUnavailableError({
      providerId: "test",
      operation: "original",
      message: secret,
      remediation: secret,
      cause: debugCause,
    });
    const defect = new ProviderUnavailableError({
      providerId: "test",
      operation: "defect",
      message: secret,
      remediation: "debug",
    });
    const typedReason = Cause.makeFailReason(error).annotate(Context.make(FailureRoleAnnotation, "rollback"));
    const defectReason = Cause.makeDieReason(defect).annotate(Context.make(FailureRoleAnnotation, "cleanup"));
    const interruptReason = Cause.makeInterruptReason(777);
    const cause = Cause.fromReasons([typedReason, defectReason, interruptReason]);
    const provider = withProviderErrorRedaction(
      {
        ...TestRuntimeProvider,
        isAvailable: Effect.failCause(cause),
        restart: () => Effect.failCause(cause),
        exportArtifact: () => Stream.failCause(cause),
      },
      createStandaloneRedactor("secrets", { redactionTokens: [secret] }),
    );
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        mode === "availability"
          ? provider.isAvailable
          : mode === "effect"
            ? provider.restart(target)
            : provider.exportArtifact({ providerId: plan.provider, ref: "fixture" }).pipe(Stream.runDrain),
      ),
    );
    if (!Exit.isFailure(exit)) throw new Error("Expected failure");
    expect(exit.cause.reasons).toHaveLength(3);
    const [first, second, third] = exit.cause.reasons;
    if (first === undefined || !Cause.isFailReason(first)) throw new Error("Expected typed reason first");
    expect(first.error).toBeInstanceOf(ProviderUnavailableError);
    expect(first.error).toMatchObject({
      message: "[redacted]",
      remediation: "[redacted]",
      operation: "original",
      cause: debugCause,
    });
    expect(Context.getOrUndefined(Cause.reasonAnnotations(first), FailureRoleAnnotation)).toBe("rollback");
    if (second === undefined || !Cause.isDieReason(second)) throw new Error("Expected the defect second");
    expect(second.defect).toBeInstanceOf(ProviderUnavailableError);
    expect(second.defect).toMatchObject({ message: "[redacted]", remediation: "debug", operation: "defect" });
    expect(Context.getOrUndefined(Cause.reasonAnnotations(second), FailureRoleAnnotation)).toBe("cleanup");
    expect(third).toBe(interruptReason);
  },
);

test("a provider failure Effect carries as a defect after its cleanup died is still redacted", async () => {
  // Given a provider whose typed failure is elected into a defect because its own finalizer died.
  const secret = "elected-provider-canary";
  const error = new ProviderUnavailableError({
    providerId: "test",
    operation: "start",
    message: secret,
    remediation: "Retry.",
  });
  const provider = withProviderErrorRedaction(
    {
      ...TestRuntimeProvider,
      restart: () => Effect.fail(error).pipe(Effect.ensuring(Effect.die(new Error("release crashed")))),
    },
    createStandaloneRedactor("secrets", { redactionTokens: [secret] }),
  );
  const exit = await Effect.runPromiseExit(provider.restart(target));
  if (!Exit.isFailure(exit)) throw new Error("Expected failure");
  // Then the secret never leaves the registry, and the failure still projects as the typed primary.
  expect(
    JSON.stringify(exit.cause.reasons.map((reason) => (Cause.isDieReason(reason) ? reason.defect : reason))),
  ).not.toContain(secret);
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    kind: "typed",
    source: "elected",
    error: { _tag: "ProviderUnavailableError", message: "[redacted]", operation: "start" },
  });
});

test("provider stream redaction keeps and redacts both a scoped stream's typed primary and its release defect (#3014)", async () => {
  const secret = "scoped-stream-primary-secret";
  const primary = new ProviderUnavailableError({
    providerId: "test",
    operation: "exportArtifact",
    message: `stream failed with ${secret}`,
    remediation: "Retry.",
  });
  const cleanup = new ProviderUnavailableError({
    providerId: "test",
    operation: "exportArtifact.close",
    message: `close failed with ${secret}`,
    remediation: "Close retry.",
  });
  const provider = withProviderErrorRedaction(
    {
      ...TestRuntimeProvider,
      exportArtifact: () =>
        Stream.unwrap(
          Effect.acquireRelease(Effect.void, () => Effect.fail(cleanup).pipe(orDieWithRole("cleanup"))).pipe(
            Effect.as(Stream.fail(primary)),
          ),
        ),
    },
    createStandaloneRedactor("secrets", { redactionTokens: [secret] }),
  );
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      provider.exportArtifact({ providerId: plan.provider, ref: "fixture" }).pipe(Stream.runDrain),
    ),
  );
  if (!Exit.isFailure(exit)) throw new Error("Expected failure");
  expect(Cause.pretty(exit.cause)).not.toContain(secret);
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    kind: "typed",
    error: {
      _tag: "ProviderUnavailableError",
      operation: "exportArtifact",
      message: "stream failed with [redacted]",
    },
    additionalErrors: [
      {
        role: "cleanup",
        error: {
          _tag: "ProviderUnavailableError",
          operation: "exportArtifact.close",
          message: "close failed with [redacted]",
        },
      },
    ],
  });
});

test("provider stream redaction redacts a close-only ProviderError defect after normal completion or early stop (#3014)", async () => {
  const secret = "close-only-provider-stream-secret";
  const cleanup = new ProviderUnavailableError({
    providerId: "test",
    operation: "exportArtifact.close",
    message: `close failed with ${secret}`,
    remediation: "Close retry.",
  });
  const provider = withProviderErrorRedaction(
    {
      ...TestRuntimeProvider,
      exportArtifact: () =>
        Stream.unwrap(
          Effect.acquireRelease(Effect.void, () => Effect.fail(cleanup).pipe(orDieWithRole("cleanup"))).pipe(
            Effect.as(Stream.make(new Uint8Array([1]), new Uint8Array([2]))),
          ),
        ),
    },
    createStandaloneRedactor("secrets", { redactionTokens: [secret] }),
  );

  for (const mode of ["complete", "take-one"] as const) {
    const stream = provider.exportArtifact({ providerId: plan.provider, ref: "fixture" });
    const exit = await Effect.runPromiseExit(
      Effect.scoped((mode === "take-one" ? Stream.take(stream, 1) : stream).pipe(Stream.runDrain)),
    );
    if (!Exit.isFailure(exit)) throw new Error(`Expected close-only failure for ${mode}`);
    expect(Cause.pretty(exit.cause)).not.toContain(secret);
    expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
      kind: "defect",
      error: {
        _tag: "ProviderUnavailableError",
        operation: "exportArtifact.close",
        message: "close failed with [redacted]",
      },
    });
  }
});

test("native restore forwards the caller's pre-publication check and keeps its failure unredacted", async () => {
  const secret = "restore-before-commit-canary";
  let forwarded: unknown;
  const provider = withProviderErrorRedaction(
    {
      ...TestRuntimeProvider,
      restoreVolume: (_spec, options) => {
        forwarded = options?.beforeCommit;
        return options?.beforeCommit ?? Effect.void;
      },
    },
    createStandaloneRedactor("secrets", { redactionTokens: [secret] }),
  );
  const beforeCommit = Effect.fail(secret);

  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      provider.restoreVolume(
        {
          snapshot: {
            provider: plan.provider,
            id: "snap",
            digest: "sha256:snap",
            sizeBytes: 1,
            format: "native",
          },
          target: { app: target.app, store: "data" },
          expectedTargetGeneration: "00000000-0000-4000-8000-000000000001",
        },
        { beforeCommit },
      ),
    ),
  );

  expect(forwarded).toBe(beforeCommit);
  expect(exit).toStrictEqual(Exit.fail(secret));
});

test("a pending abort preserves the redacted provider failure alongside interruption", async () => {
  const controller = new AbortController();
  const secret = "provider-interrupt-canary";
  const error = new ProviderUnavailableError({
    providerId: "test",
    operation: "restart",
    message: secret,
    remediation: "Retry.",
  });
  const provider = withProviderErrorRedaction(
    {
      ...TestRuntimeProvider,
      restart: () =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* Effect.yieldNow;
            controller.abort("SIGINT");
            return yield* Effect.fail(error);
          }),
        ),
    },
    createStandaloneRedactor("secrets", { redactionTokens: [secret] }),
  );
  const exit = await Effect.runPromiseExit(provider.restart(target), { signal: controller.signal });
  if (!Exit.isFailure(exit)) throw new Error("Expected failure");
  expect(exit.cause.reasons.some(Cause.isInterruptReason)).toBe(true);
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    kind: "typed",
    error: { _tag: "ProviderUnavailableError", message: "[redacted]" },
  });
});

test("redaction leaves running provider work interruptible", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let completed = false;
  const provider = withProviderErrorRedaction(
    {
      ...TestRuntimeProvider,
      restart: () =>
        Effect.gen(function* () {
          started.resolve();
          yield* Effect.promise(() => release.promise);
          completed = true;
          return yield* Effect.die("provider continued after cancellation");
        }),
    },
    createStandaloneRedactor("secrets"),
  );
  const running = Effect.runPromiseExit(provider.restart(target), { signal: controller.signal });
  await started.promise;
  controller.abort("SIGINT");
  release.resolve();
  const exit = await running;
  expect(completed).toBe(false);
  if (!Exit.isFailure(exit)) throw new Error("Expected interruption");
  expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
});
