import { ProcessExecError } from "@lando/sdk/errors";
import type { CommandOutput, CommandOutputChunk } from "@lando/sdk/schema";
import type { StreamFrameSinkShape } from "@lando/sdk/services";
import { Context, Effect } from "effect";

export interface ChildOutputPolicy {
  readonly native: boolean;
  readonly stdin: boolean;
  readonly stream:
    | (() => Effect.Effect<
        { readonly sink: StreamFrameSinkShape; readonly finish: () => Effect.Effect<void> },
        never,
        import("@lando/redaction/service").RedactionService | import("@lando/sdk/services").Renderer
      >)
    | undefined;
  readonly append: (
    cmd: string,
    raw: { readonly stdout: string; readonly stderr: string },
    output: { readonly stdout: string; readonly stderr: string },
  ) => Effect.Effect<void, ProcessExecError>;
  readonly collect: (channel: CommandOutputChunk["_tag"], chunk: string) => void;
  readonly markTruncated: () => void;
  readonly output: () => CommandOutput | undefined;
  readonly check: Effect.Effect<void, ProcessExecError>;
}

export const ChildOutput = Context.Reference<ChildOutputPolicy | undefined>("@lando/core/ChildOutput", {
  defaultValue: () => undefined,
});

const channelLimit = 1024 * 1024;

export const makeChildOutputPolicy = (
  authorization: Pick<ChildOutputPolicy, "native" | "stdin" | "stream">,
): ChildOutputPolicy => {
  const chunks = new Set<CommandOutputChunk>();
  const bytes = { stdout: 0, stderr: 0 };
  const advisory = {
    stdout: { chunks: new Map<CommandOutputChunk, number>(), bytes: 0 },
    stderr: { chunks: new Map<CommandOutputChunk, number>(), bytes: 0 },
  };
  let truncated = false;
  let failure: ProcessExecError | undefined;
  return {
    ...authorization,
    check: Effect.suspend(() => (failure === undefined ? Effect.void : Effect.fail(failure))),
    append: (cmd, raw, output) =>
      Effect.suspend(() => {
        if (failure !== undefined) return Effect.fail(failure);
        const sizes = {
          stdout: Math.max(Buffer.byteLength(raw.stdout), Buffer.byteLength(output.stdout)),
          stderr: Math.max(Buffer.byteLength(raw.stderr), Buffer.byteLength(output.stderr)),
        };
        for (const kind of ["stdout", "stderr"] as const) {
          if (bytes[kind] + sizes[kind] > channelLimit) {
            failure = new ProcessExecError({
              cmd,
              message: `Invocation output exceeded the 1048576-byte ${kind} limit.`,
              remediation: "Reduce child output before retrying this command.",
            });
            return Effect.fail(failure);
          }
        }
        for (const kind of ["stdout", "stderr"] as const) {
          bytes[kind] += sizes[kind];
          if (output[kind] !== "") chunks.add({ _tag: kind, chunk: output[kind] });
        }
        return Effect.void;
      }),
    collect: (channel, chunk) => {
      if (chunk.length === 0) return;
      const size = Buffer.byteLength(chunk);
      if (size > channelLimit) {
        truncated = true;
        return;
      }
      const retained = advisory[channel];
      for (const [old, oldSize] of retained.chunks) {
        if (retained.bytes + size <= channelLimit) break;
        retained.chunks.delete(old);
        chunks.delete(old);
        retained.bytes -= oldSize;
        truncated = true;
      }
      const entry = { _tag: channel, chunk };
      retained.bytes += size;
      retained.chunks.set(entry, size);
      chunks.add(entry);
    },
    markTruncated: () => {
      truncated = true;
    },
    output: () => (chunks.size === 0 && !truncated ? undefined : { chunks: [...chunks], truncated }),
  };
};
