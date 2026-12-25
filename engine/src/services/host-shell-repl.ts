import { RedactionService } from "@lando/redaction/service";

import { FileIoError, ShellExecError } from "@lando/sdk/errors";
import { REDACTED } from "@lando/sdk/secrets";
import {
  EventService,
  type LandoEvent,
  type ProcessResult,
  type ShellInteractiveResult,
  type ShellInteractiveSpec,
  type ShellReplIO,
  type ShellReplInput,
} from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import {
  applyBunShellReplacements,
  bunShellDialectIssues,
  correctedBunShellText,
  describeBunShellIssue,
} from "./bun-shell-dialect.ts";
import { captureHostExecutionContext } from "./host-execution-context.ts";
import { DEFAULT_SHELL_HISTORY_LIMIT, appendShellHistory, readShellHistory } from "./host-shell-history.ts";
import { hostShellError, redactHostShellError, runHostShellLine } from "./host-shell-line.ts";
import { createHostShellOutput } from "./host-shell-output.ts";
import { makeHostShellLineRedaction } from "./host-shell-redaction.ts";
import {
  makeHostShellReplPorts,
  nextShellReplInput,
  parseShellExit,
  settleWithoutWaiting,
} from "./host-shell-repl-protocol.ts";
import { maskHostShellSecretReferences, resolveHostShellSecrets } from "./host-shell-secrets.ts";

type HostShellReplSpec = Omit<ShellInteractiveSpec, "io"> & { readonly io: ShellReplIO };

export const runHostShellRepl = Effect.fn("ShellRunner.interactive")(function* (
  spec: HostShellReplSpec,
  privateFileAccess: PrivateFileAccess,
): Effect.fn.Return<ShellInteractiveResult, ShellExecError> {
  const eventService = yield* Effect.serviceOption(EventService);
  const redactionService = yield* Effect.serviceOption(RedactionService);
  const redaction = makeHostShellLineRedaction(redactionService, {
    hostEnv: { ...process.env },
    declaredEnv: { ...spec.env },
  });
  let redactor = yield* redaction.redactorFor([]);
  const publish = (event: LandoEvent): Promise<void> =>
    Option.isNone(eventService)
      ? Promise.resolve()
      : Effect.runPromise(eventService.value.publish(event).pipe(Effect.ignore));
  const { close, prompt, writeStdout, writeStderr } = makeHostShellReplPorts(spec.io);
  return yield* Effect.tryPromise({
    try: async (effectSignal) => {
      const iterator = spec.io.input[Symbol.asyncIterator]();
      const historyLimit = spec.historyLimit ?? DEFAULT_SHELL_HISTORY_LIMIT;
      if (spec.historyFile !== undefined)
        await readShellHistory(spec.historyFile, historyLimit, privateFileAccess);
      let lastStatus = 0;
      let pending: Promise<ShellReplInput> | undefined;
      let abortIdle: (() => void) | undefined;
      const idleAbort = new Promise<ShellReplInput>((resolve) => {
        abortIdle = () => resolve({ _tag: "interrupt" });
      });
      const aborted = (): boolean => spec.signal?.aborted === true || effectSignal.aborted;
      const abortSession = (): void => {
        close();
        abortIdle?.();
      };
      spec.signal?.addEventListener("abort", abortSession, { once: true });
      effectSignal.addEventListener("abort", abortSession, { once: true });
      if (aborted()) abortSession();
      try {
        while (true) {
          if (aborted()) return { exitCode: 130 };
          pending ??= nextShellReplInput(iterator);
          const input = await Promise.race([pending, idleAbort]);
          pending = undefined;
          if (aborted()) return { exitCode: 130 };
          if (input._tag === "eof") return { exitCode: lastStatus };
          if (input._tag === "interrupt") {
            lastStatus = 130;
            prompt();
            continue;
          }
          const line = input.line.trim();
          if (line.length === 0) continue;
          const exitCode = parseShellExit(line, lastStatus);
          if (exitCode !== undefined) return { exitCode };
          const captured = captureHostExecutionContext(spec);
          const lineEnv = { hostEnv: captured.env, declaredEnv: captured.explicitEnv };
          redactor = await Effect.runPromise(redaction.redactorFor([], lineEnv));
          const resolution = await Effect.runPromise(
            Effect.result(
              resolveHostShellSecrets(line, (reference) =>
                spec.resolveSecret(reference).pipe(Effect.tap((value) => redaction.register(value))),
              ),
            ),
          );
          if (resolution._tag === "Failure") {
            writeStderr(`${redactor.redactString(resolution.failure.message)}\n`);
            prompt();
            continue;
          }
          const resolved = resolution.success;
          redactor = await Effect.runPromise(redaction.redactorFor(resolved.values, lineEnv));
          // Secret values are data, not shell syntax: scan the typed line with each reference blanked.
          const masked = maskHostShellSecretReferences(line);
          const dialectIssues = bunShellDialectIssues(masked);
          if (dialectIssues.length > 0) {
            for (const issue of dialectIssues)
              writeStderr(
                `${redactor.redactString(`${describeBunShellIssue(issue)} ${issue.suggestion}`)}\n`,
              );
            // Offer the fixed line for the user to run or edit; nothing runs until they press Enter.
            const corrected =
              correctedBunShellText(masked) === undefined
                ? undefined
                : applyBunShellReplacements(line, dialectIssues);
            if (corrected !== undefined) writeStderr("Press Enter to run the corrected line, or edit it.\n");
            lastStatus = 2;
            prompt(corrected);
            continue;
          }
          if (aborted()) return { exitCode: 130 };
          const command = redactor.redactString(
            resolved.fragments.reduce(
              (text, fragment, index) => `${text}${index === 0 ? "" : REDACTED}${fragment}`,
              "",
            ),
          );
          await publish({
            _tag: "pre-shell-exec",
            command,
            ...(spec.cwd === undefined ? {} : { cwd: redactor.redactString(spec.cwd) }),
          });
          const controller = new AbortController();
          const abort = (): void => controller.abort();
          spec.signal?.addEventListener("abort", abort, { once: true });
          effectSignal.addEventListener("abort", abort, { once: true });
          if (aborted()) controller.abort();
          const persistHistory = async (): Promise<void> => {
            if (spec.historyFile === undefined) return;
            await appendShellHistory(spec.historyFile, command, historyLimit, privateFileAccess);
          };
          const values = await Effect.runPromise(redaction.payloadValuesFor(resolved.values, lineEnv));
          const output = createHostShellOutput({
            getValues: values,
            emit: (channel, bytes) => {
              if (channel === "stdout") writeStdout(bytes);
              else writeStderr(bytes);
            },
          });
          const publishPost = (exitCode: number): Promise<void> =>
            publish({
              _tag: "post-shell-exec",
              command,
              ...(spec.cwd === undefined ? {} : { cwd: redactor.redactString(spec.cwd) }),
              exitCode,
              stdout: redactor.redactString(output.capturedText("stdout")),
              stderr: redactor.redactString(output.capturedText("stderr")),
            });
          let result: ProcessResult = { exitCode: 130, stdout: "", stderr: "" };
          let inputFailure: { readonly cause: unknown } | undefined;
          try {
            const execution = runHostShellLine(
              {
                fragments: resolved.fragments,
                values: resolved.values,
                ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
                ...(spec.env === undefined ? {} : { env: spec.env }),
                signal: controller.signal,
                writeStdout: (chunk) => output.write("stdout", chunk),
                writeStderr: (chunk) => output.write("stderr", chunk),
              },
              captured,
            );
            pending = nextShellReplInput(iterator);
            const raced = await Promise.race([
              execution.then((lineResult) => ({ kind: "result" as const, result: lineResult })),
              pending.then(
                (event) => ({ kind: "input" as const, event }),
                (cause: unknown) => ({ kind: "input-failed" as const, cause }),
              ),
            ]);
            if (raced.kind === "input-failed") {
              // Stop and join the line first: it must not outlive the REPL or write after the final flush.
              inputFailure = { cause: raced.cause };
              pending = undefined;
              controller.abort();
              await execution.then(
                () => undefined,
                () => undefined,
              );
            } else if (raced.kind === "input" && raced.event._tag === "interrupt") {
              // The interrupt is consumed here, even when the aborted line rejects below.
              pending = undefined;
              controller.abort();
              result = await execution;
            } else {
              result = raced.kind === "result" ? raced.result : await execution;
              if (raced.kind === "input") pending = Promise.resolve(raced.event);
            }
          } catch (cause) {
            if (controller.signal.aborted) {
              if (aborted()) {
                output.flush();
                return { exitCode: 130 };
              }
              result = { exitCode: 130, stdout: "", stderr: "" };
            } else {
              output.flush();
              const message = redactor.redactString(
                cause instanceof Error ? cause.message : "Host shell evaluator failed.",
              );
              throw new ShellExecError({
                message,
                command,
                ...(spec.cwd === undefined ? {} : { cwd: redactor.redactString(spec.cwd) }),
                cause: redactor.redactValue(cause),
                remediation: redactor.redactString(
                  cause instanceof FileIoError
                    ? cause.remediation
                    : "Fix the Bun Shell command so it succeeds in the reported working directory, then re-run.",
                ),
              });
            }
          } finally {
            spec.signal?.removeEventListener("abort", abort);
            effectSignal.removeEventListener("abort", abort);
          }
          output.flush();
          lastStatus = result.exitCode;
          await publishPost(result.exitCode);
          await persistHistory();
          if (inputFailure !== undefined) throw inputFailure.cause;
          if (aborted()) return { exitCode: 130 };
          const lastByte = output.lastEmittedByte();
          if (lastByte !== undefined && lastByte !== 0x0a) writeStdout("\n");
          prompt();
        }
      } finally {
        spec.signal?.removeEventListener("abort", abortSession);
        effectSignal.removeEventListener("abort", abortSession);
        close();
        settleWithoutWaiting(pending);
        settleWithoutWaiting(Promise.resolve().then(() => iterator.return?.()));
      }
    },
    catch: (cause) =>
      cause instanceof ShellExecError
        ? redactHostShellError(redactor, cause)
        : hostShellError(
            redactor.redactString(cause instanceof Error ? cause.message : "Host shell REPL failed."),
            REDACTED,
            redactor.redactValue(cause),
          ),
  }).pipe(Effect.ensuring(Effect.sync(close)));
});
