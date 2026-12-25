import { expect, test } from "bun:test";
import {
  FailureRoleAnnotation,
  failureOutcomeFromCause,
  mapDefectCause,
  mapFailures,
  mapStreamCause,
  mapStreamFailures,
  mergeFailure,
  orDieWithRole,
} from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Cause, Context, Effect, Exit, Stream } from "effect";

test("defect sanitization retains every reason, its kind and annotations", () => {
  const annotation = Context.Reference("test/defect-mapping", { defaultValue: () => "absent" });
  const cause = Cause.annotate(
    Cause.combine(
      mergeFailure(Cause.die("private-primary"), Cause.die("private-cleanup"), "cleanup"),
      Cause.combine(Cause.fail("typed"), Cause.interrupt(7)),
    ),
    Context.make(annotation, "present"),
  );

  const sanitized = mapDefectCause(cause, (_defect, role) => `safe:${role ?? "primary"}`);

  expect(sanitized.reasons.map((reason) => reason._tag)).toEqual(["Die", "Die", "Fail", "Interrupt"]);
  expect(sanitized.reasons.filter(Cause.isDieReason).map((reason) => reason.defect)).toEqual([
    "safe:primary",
    "safe:cleanup",
  ]);
  expect(sanitized.reasons.filter((reason) => !Cause.isDieReason(reason))).toEqual(
    cause.reasons.filter((reason) => !Cause.isDieReason(reason)),
  );
  expect(
    sanitized.reasons.map((reason) =>
      Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
    ),
  ).toEqual([undefined, "cleanup", undefined, undefined]);
  expect(sanitized.reasons.map((reason) => Context.get(Cause.reasonAnnotations(reason), annotation))).toEqual(
    ["present", "present", "present", "present"],
  );
});

for (const kind of ["effect", "stream"] as const) {
  for (const style of ["data-first", "pipeable"] as const) {
    test(`${kind} ${style} maps primary and cleanup failures while retaining annotations, defects and interrupts`, () => {
      const annotation = Context.Reference("test/mapping", { defaultValue: () => "absent" });
      const cause = Cause.annotate(
        Cause.combine(
          mergeFailure(Cause.fail("primary"), Cause.fail("cleanup"), "cleanup"),
          Cause.combine(Cause.die("defect"), Cause.interrupt(7)),
        ),
        Context.make(annotation, "present"),
      );
      const mapper = (error: string, role: "cleanup" | "rollback" | "peer" | undefined) =>
        `${role ?? "primary"}:${error}`;

      const exit = Effect.runSyncExit(
        kind === "effect"
          ? style === "data-first"
            ? mapFailures(Effect.failCause(cause), mapper)
            : Effect.failCause(cause).pipe(mapFailures(mapper))
          : Stream.runCollect(
              style === "data-first"
                ? mapStreamFailures(Stream.failCause(cause), mapper)
                : Stream.failCause(cause).pipe(mapStreamFailures(mapper)),
            ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)).toEqual([
          "primary:primary",
          "cleanup:cleanup",
        ]);
        expect(
          exit.cause.reasons.map((reason) =>
            Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
          ),
        ).toEqual([undefined, "cleanup", undefined, undefined]);
        expect(
          exit.cause.reasons.map((reason) => Context.get(Cause.reasonAnnotations(reason), annotation)),
        ).toEqual(["present", "present", "present", "present"]);
        expect(exit.cause.reasons.filter((reason) => !Cause.isFailReason(reason))).toEqual(
          cause.reasons.filter((reason) => !Cause.isFailReason(reason)),
        );
      }
    });
  }

  test(`${kind} leaves interrupt-only causes untouched`, () => {
    const cause = Cause.interrupt(7);
    const mapper = () => "unexpected";
    const exit = Effect.runSyncExit(
      kind === "effect"
        ? mapFailures(Effect.failCause(cause), mapper)
        : Stream.runCollect(mapStreamFailures(Stream.failCause(cause), mapper)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.reasons).toEqual(cause.reasons);
  });

  test(`${kind} leaves success untouched without invoking the mapper`, () => {
    let calls = 0;
    const mapper = () => {
      calls++;
      return "unexpected";
    };
    const result =
      kind === "effect"
        ? Effect.runSync(mapFailures(Effect.succeed([1, 2]), mapper))
        : Effect.runSync(Stream.runCollect(mapStreamFailures(Stream.make(1, 2), mapper)));
    expect(result).toEqual([1, 2]);
    expect(calls).toBe(0);
  });
}

test("mapFailures maps an elected typed primary when a scoped release also defects (#3013)", () => {
  const annotation = Context.Reference("test/elected-mapping", { defaultValue: () => "absent" });
  const primary = new ProviderUnavailableError({
    providerId: "test",
    operation: "start",
    message: "raw primary secret",
    remediation: "Retry.",
  });
  const cleanup = new Error("release crashed");
  const seen: Array<{ readonly error: unknown; readonly role: string | undefined }> = [];

  const effect = Effect.scoped(
    Effect.acquireRelease(Effect.void, () => Effect.fail(cleanup).pipe(orDieWithRole("cleanup"))).pipe(
      Effect.andThen(Effect.fail(primary)),
    ),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(Cause.annotate(cause, Context.make(annotation, "present"))),
    ),
    mapFailures((error, role) => {
      seen.push({ error, role });
      return new ProviderUnavailableError({
        providerId: "test",
        operation: "mapped",
        message: "mapped primary",
        remediation: "Mapped retry.",
      });
    }),
  );

  const exit = Effect.runSyncExit(effect);
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) return;
  expect(seen).toEqual([{ error: primary, role: undefined }]);
  const outcome = failureOutcomeFromCause(exit.cause);
  expect(outcome).toMatchObject({
    kind: "typed",
    source: "elected",
    error: { _tag: "ProviderUnavailableError", operation: "mapped", message: "mapped primary" },
    additionalErrors: [{ role: "cleanup", error: cleanup }],
  });
  expect(
    exit.cause.reasons.map((reason) => Context.get(Cause.reasonAnnotations(reason), annotation)),
  ).toEqual(["present", "present"]);
});

test("mapFailures converts an elected typed primary to a Fail reason when mapped to a non-diagnostic value (#3013)", () => {
  const primary = new ProviderUnavailableError({
    providerId: "test",
    operation: "start",
    message: "original",
    remediation: "Retry.",
  });
  const exit = Effect.runSyncExit(
    Effect.fail(primary).pipe(
      Effect.ensuring(Effect.fail(new Error("cleanup failed")).pipe(orDieWithRole("cleanup"))),
      mapFailures(() => "non-diagnostic-mapped"),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) return;
  expect(exit.cause.reasons.map((reason) => reason._tag)).toEqual(["Fail", "Die"]);
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    kind: "typed",
    error: "non-diagnostic-mapped",
    additionalErrors: [{ role: "cleanup" }],
  });
});

test("mapFailures never invokes the mapper on genuine defects when no typed primary was elected (#3013)", () => {
  let called = false;
  const exit = Effect.runSyncExit(
    Effect.die(new Error("genuine crash")).pipe(
      Effect.ensuring(Effect.fail(new Error("cleanup crash")).pipe(orDieWithRole("cleanup"))),
      mapFailures((error) => {
        called = true;
        return error;
      }),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(called).toBe(false);
});

test("mapStreamFailures preserves a scoped stream's typed primary when release also defects (#3014)", () => {
  const primary = new ProviderUnavailableError({
    providerId: "test",
    operation: "stream",
    message: "raw stream error",
    remediation: "Retry stream.",
  });
  const cleanup = new Error("close crashed");
  const scoped = Stream.unwrap(
    Effect.acquireRelease(Effect.void, () => Effect.fail(cleanup).pipe(orDieWithRole("cleanup"))).pipe(
      Effect.as(Stream.concat(Stream.make("chunk-1"), Stream.fail(primary))),
    ),
  );

  const exit = Effect.runSyncExit(
    Stream.runCollect(
      mapStreamFailures(
        scoped,
        (error) =>
          new ProviderUnavailableError({
            providerId: "test",
            operation: "stream-mapped",
            message: `mapped:${error.message}`,
            remediation: error.remediation,
          }),
      ),
    ),
  );

  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) return;
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    kind: "typed",
    error: {
      _tag: "ProviderUnavailableError",
      operation: "stream-mapped",
      message: "mapped:raw stream error",
    },
    additionalErrors: [{ role: "cleanup", error: cleanup }],
  });
});

test("mapStreamCause intercepts close-only scope release defects while skipping clean completion (#3014)", () => {
  const cleanup = new Error("close-only crash");
  const scopedFailsOnClose = Stream.unwrap(
    Effect.acquireRelease(Effect.void, () => Effect.fail(cleanup).pipe(orDieWithRole("cleanup"))).pipe(
      Effect.as(Stream.make("a", "b")),
    ),
  );
  let closeDefectCalls = 0;
  const exit = Effect.runSyncExit(
    Stream.runCollect(
      mapStreamCause(scopedFailsOnClose, (cause) => {
        closeDefectCalls += 1;
        return Effect.failCause(cause);
      }),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === cleanup)).toBe(
      true,
    );
  }
  expect(closeDefectCalls).toBe(1);

  let cleanCalls = 0;
  const scopedClean = Stream.unwrap(
    Effect.acquireRelease(Effect.void, () => Effect.void).pipe(Effect.as(Stream.make("a", "b"))),
  );
  const cleanResult = Effect.runSync(
    Stream.runCollect(
      mapStreamCause(scopedClean, (cause) => {
        cleanCalls += 1;
        return Effect.failCause(cause);
      }),
    ),
  );
  expect(cleanResult).toEqual(["a", "b"]);
  expect(cleanCalls).toBe(0);
});

test("mapStreamCause annotates unannotated stream release failures with role cleanup (#3014)", () => {
  const primary = new ProviderUnavailableError({
    providerId: "test",
    operation: "stream",
    message: "stream failed",
    remediation: "Retry.",
  });
  const unannotatedRelease = new Error("unannotated close crash");
  const scoped = Stream.unwrap(
    Effect.acquireRelease(Effect.void, () => Effect.die(unannotatedRelease)).pipe(
      Effect.as(Stream.fail(primary)),
    ),
  );
  const exit = Effect.runSyncExit(
    Stream.runCollect(mapStreamCause(scoped, (cause) => Effect.failCause(cause))),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) return;
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    kind: "typed",
    error: primary,
    additionalErrors: [{ role: "cleanup", error: unannotatedRelease }],
  });
});

test("mapStreamCause outer-scope finalizer keeps cleanup role and ConvertedDefectAnnotation so downstream defects stay primary (#3014)", () => {
  const downstreamDefect = new Error("downstream consumer crashed");
  const releaseError = new ProviderUnavailableError({
    providerId: "test",
    operation: "close",
    message: "raw release error",
    remediation: "Retry close.",
  });
  const mappedRelease = new ProviderUnavailableError({
    providerId: "test",
    operation: "close",
    message: "redacted release error",
    remediation: "Retry close.",
  });
  const scoped = Stream.unwrap(
    Effect.acquireRelease(Effect.void, () => Effect.die(releaseError)).pipe(Effect.as(Stream.make("item"))),
  );
  const exit = Effect.runSyncExit(
    Stream.runForEach(
      mapStreamCause(scoped, () => Effect.fail(mappedRelease)),
      () => Effect.die(downstreamDefect),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) return;
  expect(failureOutcomeFromCause(exit.cause)).toMatchObject({
    kind: "defect",
    error: downstreamDefect,
    additionalErrors: [{ role: "cleanup", error: mappedRelease }],
  });
});
