import { mapDefectCause, mapStreamFailures, withDeadline } from "@lando/sdk/command-result";
import { classifyDatabaseClientResult, databaseServerStarting } from "@lando/sdk/database-creds";
import type { SqlCredentialApplyError, SqlCredentialMember } from "@lando/sdk/errors";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import type { CredentialClock } from "./credential-clock.ts";
import { mssqlClientShell, takeMssqlBootVerdict } from "./mssql-boot.ts";
import type { AdapterContext, ClientRequest, ClientResult, CredentialStep } from "./types.ts";

const maxOutputBytes = 64 * 1024;
const transientClientDiagnostic =
  /connection refused|connection timed out|connection reset by peer|(?:login|connection|server selection|query|socket) timeout expired|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERROR 200[23]\b|TCP Provider: Error code 0x274D\b/iu;

export const classifyAdminFailure = (
  context: AdapterContext,
  result: ClientResult,
  privilegeDenied: (result: ClientResult) => boolean,
): Effect.Effect<"rejected" | "insufficient-privilege", SqlCredentialApplyError> => {
  if (result.state === "rejected") return Effect.succeed("rejected");
  if (privilegeDenied(result)) return Effect.succeed("insufficient-privilege");
  if (result.state === "unverified" || result.exitCode !== 0) {
    return Effect.fail(
      context.failure("Could not prove an administrator login against the database client.", result.exitCode),
    );
  }
  return Effect.succeed("rejected");
};

export const step = (members: readonly SqlCredentialMember[], request: ClientRequest): CredentialStep => ({
  members,
  request,
});

export const firstTrimmedLine = (stdout: string): string =>
  stdout
    .split(/\r?\n/u)
    .find((entry) => entry.trim().length > 0)
    ?.trim() ?? "";

export const credentialClient = (options: {
  readonly provider: Pick<RuntimeProviderShape, "execStream">;
  readonly target: Parameters<RuntimeProviderShape["execStream"]>[0];
  readonly family: AdapterContext["family"];
  readonly failure: AdapterContext["failure"];
  readonly clock?: CredentialClock;
}) => {
  const { provider, target, family, failure, clock } = options;
  // A retryable refusal before the answer is a server that is still starting.
  const starting = clock?.allowStartupWait ?? Effect.void;
  const session = Effect.fnUntraced(function* (call: ClientRequest) {
    // One SQL Server client session answers a refused login and this boot's log in the same exec.
    const shell = family === "mssql" && call.helper !== true ? mssqlClientShell(call.argv) : undefined;
    const out = new TextDecoder();
    const err = new TextDecoder();
    let stdout = "";
    let stderr = "";
    let length = 0;
    let exitCode: number | undefined;
    const input = call.stdin;
    const stdinStream =
      input === undefined
        ? undefined
        : {
            async *[Symbol.asyncIterator]() {
              yield new TextEncoder().encode(input);
            },
          };
    const settled = yield* withDeadline(
      provider
        .execStream(target, {
          command: shell?.command ?? call.argv,
          ...(call.env === undefined ? {} : { env: { LANG: "C.UTF-8", LC_ALL: "C.UTF-8", ...call.env } }),
          ...(stdinStream === undefined ? {} : { stdinStream }),
        })
        .pipe(
          mapStreamFailures((error) =>
            failure(
              "The provider could not execute the database client.",
              undefined,
              error._tag === "ServiceExecError" ||
                error._tag === "ProviderInternalError" ||
                error._tag === "ProviderUnavailableError"
                ? "transient"
                : undefined,
            ),
          ),
          Stream.runForEach((chunk) => {
            if (exitCode !== undefined)
              return Effect.fail(failure("Unexpected output after the database client exited."));
            if ("exitCode" in chunk) exitCode = chunk.exitCode;
            else {
              length += chunk.chunk.byteLength;
              if (length > maxOutputBytes)
                return Effect.fail(failure("The database client exceeded its output bound."));
              if (chunk.kind === "stderr") stderr += err.decode(chunk.chunk, { stream: true });
              else stdout += out.decode(chunk.chunk, { stream: true });
            }
            return Effect.void;
          }),
          Effect.catchCause((cause) =>
            Effect.failCause(mapDefectCause(cause, () => "The database client failed unexpectedly.")),
          ),
          Effect.scoped,
        ),
      "15 seconds",
    );
    if (settled._tag === "TimedOut") {
      yield* starting;
      return yield* failure("The database client timed out.", undefined, "transient");
    }
    if (exitCode === undefined) {
      yield* starting;
      return yield* failure(
        "The provider did not report a database client exit status.",
        undefined,
        "transient",
      );
    }
    stderr += err.decode();
    const verdict = shell === undefined ? undefined : takeMssqlBootVerdict(shell, stderr);
    if (verdict !== undefined) stderr = verdict.stderr;
    const state = classifyDatabaseClientResult(family, { exitCode, stderr });
    // A wrapped session refuses a login with the same diagnostic while it is still starting, so
    // that refusal is proof of nothing until this boot's error log shows recovery. A helper has no
    // verdict: its refusal is the batch's own result, and the caller decides what it means.
    if (verdict !== undefined && state === "rejected" && verdict.recovered !== true) {
      yield* starting;
      return yield* failure("The database server is still starting up or recovering.", exitCode, "transient");
    }
    if (state === "unverified" && databaseServerStarting(family, { exitCode, stderr })) {
      yield* starting;
      return yield* failure("The database server is still starting up or recovering.", exitCode, "transient");
    }
    if (state === "unverified" && transientClientDiagnostic.test(stderr)) {
      yield* starting;
      return yield* failure(
        "The database client could not reach the server or timed out.",
        exitCode,
        "transient",
      );
    }
    // A classified client session is a database answer. A shell helper's exit status is not, so a
    // successful listener or address script never starts a credential window.
    if (state !== "unverified" && call.helper !== true) yield* clock?.answered ?? Effect.void;
    return {
      stdout: stdout + out.decode(),
      stderr,
      exitCode,
      state,
    };
  });
  return (call: ClientRequest) => (clock === undefined ? session(call) : clock.around(session(call)));
};
