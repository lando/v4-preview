import { ServiceExecError } from "@lando/sdk/errors";
import type { AppPlanBase } from "@lando/sdk/schema";
import type { CommandSpec, ExecChunk, ExecResult, ExecTarget, ProviderError } from "@lando/sdk/services";
import { Effect, type Scope, Stream } from "effect";
import { missingApi, missingRequest, missingService } from "../engine-errors.ts";
import { type ExecSupervisionOptions, supervisedExecStream } from "../exec-supervision.ts";
import {
  CRUN_EXEC_DENIED,
  CRUN_EXEC_OOM_SCORE_ADJ_ISSUE,
  CRUN_EXEC_OOM_SCORE_ADJ_REMEDIATION,
  isCrunExecOomScoreAdjDenial,
} from "./crun-exec-oom-score-adj.ts";
import {
  type ExecOptions as TransportOptions,
  isPodmanAttachCopyError,
  execStream as transportExecStream,
} from "./exec-transport.ts";

export interface ExecOptions extends TransportOptions, ExecSupervisionOptions {
  /** The engine is known to fail execs with crun's oom_score_adj denial (`LANDO_CRUN_EXEC_DENIED`). */
  readonly crunExecDenied?: boolean;
  /** An internal probe or control command: dispatch straight to the transport, never supervised. */
  readonly raw?: boolean;
}

// Podman's exit status when the OCI runtime could not start the exec'd command.
const PODMAN_EXEC_CANNOT_INVOKE = 126;

// When crun cannot start the command, its error is the first output Podman writes and Podman's
// attach reset follows. Only an engine known to deny execs is checked, so command output elsewhere
// is never reinterpreted.
const withCrunExecDenial = (
  target: ExecTarget,
  options: ExecOptions,
  chunks: Stream.Stream<ExecChunk, ProviderError, Scope.Scope>,
): Stream.Stream<ExecChunk, ProviderError, Scope.Scope> => {
  if (options.crunExecDenied !== true) return chunks;
  const decoder = new TextDecoder();
  let firstOutputIsDenial: boolean | undefined;
  return chunks.pipe(
    Stream.flatMap((chunk): Stream.Stream<ExecChunk, ServiceExecError> => {
      if ("exitCode" in chunk)
        return chunk.exitCode === PODMAN_EXEC_CANNOT_INVOKE && firstOutputIsDenial === true
          ? Stream.fail(
              new ServiceExecError({
                providerId: options.ctx.providerId,
                operation: "exec",
                service: target.service,
                message: `crun could not start the command in service ${String(target.service)}: Podman asked it to lower the exec process's oom_score_adj (${CRUN_EXEC_OOM_SCORE_ADJ_ISSUE}).`,
                details: { exitCode: chunk.exitCode, code: CRUN_EXEC_DENIED },
                remediation: CRUN_EXEC_OOM_SCORE_ADJ_REMEDIATION,
              }),
            )
          : Stream.make(chunk);
      if (firstOutputIsDenial === false) return Stream.make(chunk);
      const text = decoder.decode(chunk.chunk);
      firstOutputIsDenial ??= isCrunExecOomScoreAdjDenial(text);
      return firstOutputIsDenial && chunk.kind === "stderr" && isPodmanAttachCopyError(text)
        ? Stream.empty
        : Stream.make(chunk);
    }),
  );
};

export const execStream = (
  plan: AppPlanBase,
  target: ExecTarget,
  command: CommandSpec,
  options: ExecOptions,
): Stream.Stream<ExecChunk, ProviderError, Scope.Scope> =>
  Stream.suspend(() => {
    if (plan.services[target.service] === undefined)
      return Stream.fail(missingService(options.ctx, target, "exec"));
    if (options.api === undefined) return Stream.fail(missingApi(options.ctx, "exec"));
    // Every user command runs under the in-container supervisor so a host interruption can stop and
    // join it. Only Lando's own probes and control execs go straight to the runtime.
    if (command.raw === true || options.raw === true) {
      // The transport has no engine-terminal mode: an internal command that asks for one would run
      // without its terminal and silently change behaviour.
      if (command.tty === true)
        return Stream.fail(
          missingRequest(
            options.ctx,
            "exec",
            "A raw exec command cannot request an engine terminal; only supervised user commands carry terminal intent.",
          ),
        );
      // A target pin binds dispatch to that native container: address the exec by id, so a container
      // recreated since activation cannot receive the command and a missing one fails as absent
      // instead of falling back to the service name.
      return withCrunExecDenial(
        target,
        options,
        transportExecStream(plan, target, command, {
          ...options,
          ...(target.expectedContainerId === undefined ? {} : { containerId: target.expectedContainerId }),
        }),
      );
    }
    return withCrunExecDenial(target, options, supervisedExecStream(plan, target, command, options));
  }).pipe(Stream.withSpan("RuntimeProvider.execStream"));

export const exec = Effect.fn("RuntimeProvider.exec")(function* (
  plan: AppPlanBase,
  target: ExecTarget,
  command: CommandSpec,
  options: ExecOptions,
): Effect.fn.Return<ExecResult, ProviderError, Scope.Scope> {
  const chunks = yield* Stream.runCollect(execStream(plan, target, command, options));
  const stdout = new TextDecoder();
  const stderr = new TextDecoder();
  let out = "";
  let err = "";
  let exitCode: number | undefined;
  for (const chunk of chunks) {
    if ("exitCode" in chunk) exitCode = chunk.exitCode;
    else if (chunk.kind === "stdout") out += stdout.decode(chunk.chunk, { stream: true });
    else err += stderr.decode(chunk.chunk, { stream: true });
  }
  out += stdout.decode();
  err += stderr.decode();
  // A signal-cut stream is cancellation, not a broken exec.
  if (exitCode === undefined && command.signal?.aborted === true) return yield* Effect.interrupt;
  if (exitCode === undefined)
    return yield* Effect.fail(
      new ServiceExecError({
        providerId: options.ctx.providerId,
        operation: "exec",
        service: target.service,
        message: "Container exec ended without an observed exit status.",
        remediation: "Check the service state and retry the command.",
      }),
    );
  return { exitCode, stdout: out, stderr: err };
}, Effect.scoped);
