import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AppPlanCacheWriter } from "@lando/engine/cache/service";
import { CommandWarnings } from "@lando/engine/services/command-warnings";
import { createBufferedRendererIO, createStdioRendererIO } from "@lando/renderer/io";
import { prepareImportDump } from "@lando/sql/dump-file";
import { Deferred, Effect, Layer, Schema } from "effect";
import { runWithProcessAbortSignal } from "../../../src/cli/compiled-runtime";
import { runWithProcessSignalReraise } from "../../../src/cli/process-signals";
import { runWithRendererHandling } from "../../../src/cli/renderer-boundary";

const [directory, mode = "wait"] = process.argv.slice(2);
if (directory === undefined) throw new Error("Missing owned fixture directory");
const record = (event: string, value?: unknown) =>
  appendFileSync(join(directory, "events"), `${JSON.stringify({ event, value })}\n`);

class CleanupError extends Schema.TaggedError<CleanupError>()("SignalCleanupError", {
  message: Schema.String,
  remediation: Schema.String,
}) {}

const keepAlive = setInterval(() => undefined, 1000);
try {
  await runWithProcessSignalReraise(async (state) => {
    if (mode === "handoff") {
      (process as NodeJS.EventEmitter).once("SIGINT", () => record("handoff-captured"));
      const { runCli } = await import("../../../src/cli/index");
      await runCli({
        argv: ["version"],
        rootUrl: import.meta.url,
        signal: state.signal,
        discovery: {
          cwd: directory,
          resolver: {
            resolve: async (cwd) => {
              record("dispatch-ready");
              while (!existsSync(join(directory, "continue"))) await Bun.sleep(10);
              return { kind: "stopped", cwd, directory, reason: "root" };
            },
          },
        },
      });
      record("dispatch-settled");
      return;
    }
    return runWithProcessAbortSignal(async (signal) => {
      signal.addEventListener("abort", () => record("abort", signal.reason), { once: true });
      const io = createBufferedRendererIO();
      const operation = Effect.scoped(
        Effect.gen(function* () {
          const warnings = yield* CommandWarnings;
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              record("finalizing");
              yield* Effect.sleep(180);
              if (warnings !== undefined) yield* warnings.addFailureNotice("Cleanup receipt retained");
              record("finalized");
              if (mode === "cleanup-error") {
                return yield* Effect.die(
                  new CleanupError({
                    message: "Cleanup failed private-signal-token",
                    remediation: "Inspect the owned fixture",
                  }),
                );
              }
            }),
          );
          if (mode === "compressed") {
            const stdinIO = createStdioRendererIO();
            yield* Effect.acquireRelease(
              Effect.sync(() => stdinIO.subscribeInput?.(() => undefined)),
              (restore) =>
                Effect.sync(() => {
                  restore?.();
                  record("raw-restored", process.stdin.isRaw);
                }),
            );
            const dump = join(directory, "fixture.sql.gz");
            writeFileSync(dump, Bun.gzipSync("select 1;"));
            return yield* Effect.scoped(
              prepareImportDump({
                file: dump,
                appRoot: directory,
                stagingDir: join(directory, "staging"),
                privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
                completeness: undefined,
              }).pipe(
                Effect.flatMap((prepared) =>
                  Effect.sync(() =>
                    record("ready", {
                      pid: process.pid,
                      workingPath: prepared.path,
                      raw: process.stdin.isRaw,
                    }),
                  ),
                ),
                Effect.andThen(Effect.never),
              ),
            );
          }
          record("ready", { pid: process.pid });
          if (mode === "cache-wait" || mode === "cache-drain") {
            const writer = yield* AppPlanCacheWriter;
            const pending = yield* Deferred.make<void>();
            yield* writer.submit(
              join(directory, "plan.bin"),
              Deferred.succeed(pending, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Effect.sync(() => record("cache-write-canceled"))),
              ),
            );
            yield* Deferred.await(pending);
            record("cache-write-started");
            if (mode === "cache-wait") return yield* Effect.never;
            return {};
          }
          if (mode === "complete" || mode === "ignored") {
            yield* Effect.sleep(350);
            return {};
          }
          if (mode.startsWith("windows-")) {
            setTimeout(() => (process as NodeJS.EventEmitter).emit(mode.slice(8)), 10);
          }
          return yield* Effect.never;
        }),
      );
      const runtime = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* Effect.addFinalizer((exit) =>
            Effect.gen(function* () {
              if (mode.startsWith("boot")) {
                record("runtime-finalizing");
                yield* Effect.sleep(180);
              }
              record("runtime-finalized", exit._tag);
              if (mode === "boot-cleanup-error") {
                return yield* Effect.die(
                  new CleanupError({
                    message: "Bootstrap cleanup failed private-signal-token",
                    remediation: "Inspect the owned fixture",
                  }),
                );
              }
            }),
          );
          if (mode.startsWith("boot")) {
            record("boot-ready", { pid: process.pid });
            return yield* Effect.never;
          }
        }),
      ).pipe(Layer.provideMerge(AppPlanCacheWriter.layer));
      await runWithRendererHandling(operation, {
        runtime,
        signal,
        rendererMode: "plain",
        command: "fixture:signal",
        invocation: { commandId: "fixture:signal", argv: [], args: {}, flags: {}, cwd: directory },
        io,
        extraRedactionTokens: ["private-signal-token"],
        resultSchema: Schema.Struct({}),
        completion: () => ({ ok: true, exitCode: 7 }),
        render: () => "completed",
        formatError: (failure) => JSON.stringify(failure),
      });
      record("rendered", { stdout: io.stdout(), stderr: io.stderr() });
    });
  });
} finally {
  clearInterval(keepAlive);
}
