import { readFile, rename } from "node:fs/promises";
import { runProbe } from "@lando/sdk/probe";
import { StateStore } from "@lando/sdk/services";
import * as StateStoreLayer from "@lando/state-store/service";
import { Duration, Effect, Result, Schema } from "effect";
import {
  clearPendingInstallCandidate,
  recordPendingInstallCandidate,
  refreshInstallRecord,
  resolveOwnedExecutable,
} from "../install/owned-executable.ts";
import { CORE_VERSION } from "../version.ts";
import { binarySwapFileSystem, swapBinary } from "./binary-swap.ts";
import { CoreReplacementPreconditionSchema, guardCoreReplacement } from "./compatibility.ts";
import { UpdatePermissionError } from "./errors.ts";
import { makeUpdateHandoff } from "./handoff.ts";

const WindowsReplacementSchema = Schema.Struct({
  executablePath: Schema.String,
  installRecordFile: Schema.String,
  attemptedVersion: Schema.String,
  stagedBinaryPath: Schema.String,
  backupPath: Schema.String,
  token: Schema.String,
  precondition: CoreReplacementPreconditionSchema,
});
const RequestSchema = WindowsReplacementSchema.pipe(
  Schema.fieldsAssign({
    parentPid: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }))),
  }),
);

const swapError = (cause?: unknown) =>
  new UpdatePermissionError({
    message: "Windows core replacement aborted because the binary could not be moved.",
    remediation:
      "Close other Lando processes and re-run lando update; completed plugin updates remain active.",
    cause,
  });

export const runWindowsReplacement = Effect.fn("Update.runWindowsReplacement")(function* (
  input: typeof WindowsReplacementSchema.Type,
  handoff: ReturnType<typeof makeUpdateHandoff>,
  move: (from: string, to: string) => Promise<void> = rename,
) {
  const outcome = yield* Effect.result(
    guardCoreReplacement(
      input.precondition,
      Effect.gen(function* () {
        const owned = yield* resolveOwnedExecutable({
          recordFile: input.installRecordFile,
          platform: "win32",
          destination: input.executablePath,
        });
        // Record the staged candidate before publication (#2090), as the
        // POSIX path does; the scheduling process already recorded it, and
        // recording the staged bytes again covers a helper run on its own.
        const stagedBytes = yield* Effect.tryPromise({
          try: () => Bun.file(input.stagedBinaryPath).bytes(),
          catch: swapError,
        });
        const candidate = {
          sha256: Bun.SHA256.hash(stagedBytes, "hex"),
          size: stagedBytes.byteLength,
          releaseVersion: input.attemptedVersion,
        };
        // A candidate the scheduling process already recorded is the one this
        // helper was asked to publish; staged bytes that differ from it were
        // swapped after recording and must not be adopted by re-recording.
        const recorded = owned.record.data.executable.pending;
        if (
          recorded !== undefined &&
          (recorded.sha256 !== candidate.sha256 || recorded.size !== candidate.size)
        ) {
          return yield* Effect.fail(
            new UpdatePermissionError({
              message:
                "Windows core replacement aborted because the staged binary is not the recorded candidate.",
              remediation:
                "Close other Lando processes and re-run lando update; completed plugin updates remain active.",
              path: input.stagedBinaryPath,
            }),
          );
        }
        const pending = {
          recordFile: input.installRecordFile,
          destination: input.executablePath,
          candidate,
        };
        yield* recordPendingInstallCandidate(pending);
        yield* swapBinary(
          input,
          Effect.gen(function* () {
            const bytes = yield* Effect.tryPromise({
              try: () => Bun.file(input.executablePath).bytes(),
              catch: swapError,
            });
            yield* refreshInstallRecord({
              recordFile: input.installRecordFile,
              record: owned.record,
              sha256: Bun.SHA256.hash(bytes, "hex"),
              size: bytes.byteLength,
              releaseVersion: input.attemptedVersion,
            });
          }),
          {
            fs: { ...binarySwapFileSystem, rename: move },
            // The deferred receipt keeps only message and remediation, so name the failed path here.
            error: (message, cause) =>
              new UpdatePermissionError({
                message: `Windows core replacement aborted: ${message}`,
                path: input.executablePath,
                remediation:
                  "Close other Lando processes and re-run lando update; completed plugin updates remain active.",
                cause,
              }),
            rollbackError: (error, cause) =>
              new UpdatePermissionError({
                message: `Windows core replacement failed (${error.message}) and its backup could not be restored.`,
                path: input.executablePath,
                remediation: `Close other Lando processes and restore ${input.backupPath} to ${input.executablePath}; completed plugin updates remain active.`,
                cause: { failure: error, rollbackFailure: cause },
              }),
          },
        ).pipe(
          // Best-effort, as on POSIX: a retained candidate is safe, and
          // clearing must never mask the replacement failure. It keeps the
          // candidate while that candidate is the binary on disk.
          Effect.tapError(() => clearPendingInstallCandidate(pending).pipe(Effect.catch(() => Effect.void))),
        );
      }),
    ),
  );
  const failure = Result.isFailure(outcome)
    ? {
        tag: outcome.failure._tag,
        message: outcome.failure.message,
        remediation:
          outcome.failure.remediation ?? "Resolve the plugin mutation conflict and re-run lando update.",
      }
    : undefined;
  yield* handoff.finishDeferred(input.token, failure);
  return failure === undefined;
});

export const runWindowsReplacementProcess = Effect.fn("Update.runWindowsReplacementProcess")(
  function* (requestPath: string, token: string) {
    yield* Schema.decodeUnknownEffect(Schema.String.check(Schema.isUUID()))(token);
    const handoff = makeUpdateHandoff(yield* StateStore);
    return yield* Effect.gen(function* () {
      const request = yield* Effect.tryPromise(() => readFile(requestPath, "utf8")).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(RequestSchema))),
      );
      if (request.token !== token) return yield* Effect.fail(swapError());
      const parentExited = yield* runProbe(
        {
          id: "update-parent-exit",
          policy: { maxAttempts: 150, delay: Duration.millis(100), timeout: Duration.seconds(15) },
          classify: { success: (dead) => (dead === true ? "green" : "yellow"), failure: () => "red" },
        },
        Effect.sync(() => {
          try {
            process.kill(request.parentPid, 0);
            return false;
          } catch (cause) {
            return cause instanceof Error && "code" in cause && cause.code === "ESRCH";
          }
        }),
      );
      if (parentExited.outcome !== "green") {
        yield* handoff.finishDeferred(request.token, {
          tag: "UpdatePermissionError",
          message: "Windows replacement aborted while waiting for the originating process to exit.",
          remediation:
            "Close other Lando processes and re-run lando update; completed plugin updates remain active.",
        });
        return false;
      }
      return yield* runWindowsReplacement(request, handoff);
    }).pipe(
      Effect.catch(() =>
        handoff
          .finishDeferred(token, {
            tag: "UpdatePermissionError",
            message: "Windows replacement aborted because its request could not be processed.",
            remediation:
              "Check the installed core version and re-run lando update; completed plugin updates remain active.",
          })
          .pipe(Effect.as(false)),
      ),
    );
  },
  Effect.provide(StateStoreLayer.layerWith({ writer: CORE_VERSION })),
);
