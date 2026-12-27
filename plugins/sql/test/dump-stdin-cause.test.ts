import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failureOutcomeFromCause, orDieWithRole } from "@lando/sdk/command-result";
import { CommandStdioError, SqlDumpIncompleteError } from "@lando/sdk/errors";
import { Cause, Context, Effect, Exit, Fiber, Option, Stream } from "effect";
import { makeMysqlDumpAdjuster } from "../src/dump-adjustments.ts";
import { prepareDumpFile } from "../src/dump-file.ts";
import { dumpCompleteness } from "../src/families.ts";
import { readServiceDump } from "./support/prepared-dump.ts";

class SourceAnnotation extends Context.Service<SourceAnnotation, string>()("sql/test/StdinAnnotation") {}

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-stdin-cause-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const prepare = (stdin: Stream.Stream<Uint8Array, CommandStdioError>, stagingDir = join(root, "stage")) =>
  prepareDumpFile({
    file: "-",
    stagingDir,
    stdin,
    privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
  }).pipe(Effect.asVoid);

const prepareAdjusted = (
  stdin: Stream.Stream<Uint8Array, CommandStdioError>,
  stagingDir = join(root, "stage"),
) =>
  readServiceDump(stagingDir, {
    file: "-",
    stdin,
    completeness: dumpCompleteness("mysql"),
    adjuster: makeMysqlDumpAdjuster("mysql"),
  }).pipe(Effect.asVoid);

const preparations = [
  ["file", prepare],
  ["adjusted", prepareAdjusted],
] as const;

const stdioFailure = () =>
  new CommandStdioError({
    message: "stdin closed early",
    command: "db:import",
    stream: "stdin",
    reason: "read",
    remediation: "Supply the complete dump.",
  });

test("interrupting active adjusted staging releases stdin and removes the partial stage", async () => {
  const blocked = Promise.withResolvers<void>();
  const bytes = new TextEncoder().encode("INSERT INTO t VALUES (1);\n");
  let released = false;
  const stdin = Stream.concat(
    Stream.fromIterable(Array.from({ length: 8 }, () => bytes)),
    Stream.unwrap(
      Effect.sync(() => {
        blocked.resolve();
        return Stream.never;
      }),
    ),
  ).pipe(
    Stream.ensuring(
      Effect.sync(() => {
        released = true;
      }),
    ),
  );

  const fiber = Effect.runFork(prepareAdjusted(stdin));
  try {
    await blocked.promise;
    expect(await readdir(join(root, "stage"))).not.toEqual([]);
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber));
  }
  expect(released).toBe(true);
  expect(await readdir(join(root, "stage"))).toEqual([]);
});

test("adjusted staging rejects a truncated gzip dump from stdin and removes the partial stage", async () => {
  const dump = "-- MySQL dump 10.13  Distrib 8.4.3\n--\nCREATE TABLE t (id int);\n";
  const exit = await Effect.runPromiseExit(prepareAdjusted(Stream.make(Bun.gzipSync(dump))));

  if (!Exit.isFailure(exit)) throw new Error("expected an incomplete dump failure");
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  expect(error).toBeInstanceOf(SqlDumpIncompleteError);
  expect(error).toMatchObject({ reason: "truncated", path: "stdin" });
  expect(await readdir(join(root, "stage"))).toEqual([]);
});

for (const compression of ["none", "gzip", "zstd"] as const) {
  const payload = new TextEncoder().encode("select 1;\n".repeat(100));
  const bytes =
    compression === "none"
      ? payload
      : compression === "gzip"
        ? Bun.gzipSync(payload)
        : Bun.zstdCompressSync(payload);
  for (const position of ["early", "prefix", "body"] as const) {
    test.each(["typed", "defect", "interrupt", "mixed"] as const)(
      `${compression} ${position} stdin preserves annotated %s reasons by identity`,
      async (kind) => {
        const failure = stdioFailure();
        const defect = new Error("producer defect");
        const cause: Cause.Cause<CommandStdioError> = Cause.annotate(
          kind === "typed"
            ? Cause.fail(failure)
            : kind === "defect"
              ? Cause.die(defect)
              : kind === "interrupt"
                ? Cause.interrupt(2046)
                : Cause.combine(Cause.fail(failure), Cause.combine(Cause.die(defect), Cause.interrupt(2046))),
          Context.make(SourceAnnotation, "stdin provenance"),
        );
        const source =
          position === "early"
            ? Stream.failCause(cause)
            : Stream.concat(
                Stream.make(bytes.subarray(0, position === "prefix" ? 1 : bytes.length)),
                Stream.failCause(cause),
              );

        const exit = await Effect.runPromiseExit(Effect.scoped(prepare(source)));

        if (!Exit.isFailure(exit)) throw new Error("expected stdin failure");
        expect(exit.cause.reasons.map((reason) => reason._tag)).toEqual(
          cause.reasons.map((reason) => reason._tag),
        );
        for (const [index, reason] of cause.reasons.entries()) {
          const actual = exit.cause.reasons[index];
          if (actual === undefined) throw new Error("missing source reason");
          expect(Context.getOrUndefined(Cause.reasonAnnotations(actual), SourceAnnotation)).toBe(
            "stdin provenance",
          );
          if (Cause.isFailReason(reason))
            expect(Cause.isFailReason(actual) && actual.error).toBe(reason.error);
          if (Cause.isDieReason(reason))
            expect(Cause.isDieReason(actual) && actual.defect).toBe(reason.defect);
          if (Cause.isInterruptReason(reason))
            expect(Cause.isInterruptReason(actual) && actual.fiberId).toBe(reason.fiberId);
        }
      },
    );
  }

  test.each(preparations)(`${compression} %s stage keeps cleanup order`, async (_kind, run) => {
    const failure = stdioFailure();
    const sourceCleanup = new Error("source cleanup");
    const outerCleanup = new Error("outer cleanup");
    const source = Stream.concat(Stream.make(bytes), Stream.fail(failure)).pipe(
      Stream.ensuring(Effect.die(sourceCleanup).pipe(orDieWithRole("cleanup"))),
    );

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        run(source).pipe(Effect.ensuring(Effect.die(outerCleanup).pipe(orDieWithRole("cleanup")))),
      ),
    );

    if (!Exit.isFailure(exit)) throw new Error("expected stdin failure");
    const outcome = failureOutcomeFromCause(exit.cause);
    expect(outcome.kind).toBe("typed");
    expect(outcome.error).toBe(failure);
    expect(outcome.additionalErrors.map(({ role }) => role)).toEqual(["cleanup", "cleanup"]);
    expect(outcome.additionalErrors[0]?.error).toBe(sourceCleanup);
    expect(outcome.additionalErrors[1]?.error).toBe(outerCleanup);
    expect(await readdir(join(root, "stage"))).toEqual([]);
  });

  test.each(preparations)(`${compression} %s stage failure beats prefetch failure`, async (_kind, run) => {
    const stagingDir = join(root, "blocked");
    await writeFile(stagingDir, "keep");
    let producerFailed = false;
    const source = Stream.concat(
      Stream.make(bytes),
      Stream.unwrap(
        Effect.sync(() => {
          producerFailed = true;
          return Stream.die(new Error("prefetched producer defect"));
        }),
      ),
    );

    const exit = await Effect.runPromiseExit(Effect.scoped(run(source, stagingDir)));

    if (!Exit.isFailure(exit)) throw new Error("expected staging failure");
    expect(producerFailed).toBe(true);
    expect(exit.cause.reasons).toMatchObject([
      {
        _tag: "Fail",
        error: {
          _tag: "DataTransferError",
          operation: "stage",
          cause: { _tag: "FileIoError", path: stagingDir },
        },
      },
    ]);
  });
}
