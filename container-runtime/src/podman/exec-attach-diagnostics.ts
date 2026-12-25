import { Effect, LogLevel } from "effect";
import type { ProviderErrorContext } from "../engine-api.ts";
import { redactorFor } from "../redact.ts";

export const makeExecAttachDiagnostics = (container: string, execId: string) => {
  const outputBytes = { stdout: 0, stderr: 0 };
  const evidence: { httpStatus: number | undefined; attachBytes: number; stdinCopyError: boolean } = {
    httpStatus: undefined,
    attachBytes: 0,
    stdinCopyError: false,
  };
  return {
    evidence,
    decoded: <A extends { readonly kind: "stdout" | "stderr"; readonly chunk: Uint8Array }>(frame: A): A => {
      outputBytes[frame.kind] += frame.chunk.byteLength;
      return frame;
    },
    complete: (
      ctx: ProviderErrorContext,
      exitCode: number,
      completion: "eof" | "reset" | "inspect-poll" | "instance-ended",
    ) =>
      Effect.gen(function* () {
        if (!(yield* LogLevel.isEnabled("Debug"))) return;
        const redactor = redactorFor(ctx);
        yield* Effect.logDebug("Container exec attachment completed.").pipe(
          Effect.annotateLogs({
            container: redactor.redactString(container),
            execId: redactor.redactString(execId),
            ...evidence,
            stdoutBytes: outputBytes.stdout,
            stderrBytes: outputBytes.stderr,
            completion,
            exitCode,
          }),
        );
      }),
  };
};
