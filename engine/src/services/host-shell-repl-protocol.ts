import type { ShellReplIO, ShellReplInput } from "@lando/sdk/services";

const EXIT_LINE = /^exit(?:\s+([+-]?[0-9]+))?\s*$/;

/** Async, so an iterator that throws synchronously fails the read like one that rejects. */
export const nextShellReplInput = async (
  iterator: AsyncIterator<ShellReplInput>,
): Promise<ShellReplInput> => {
  const result = await iterator.next();
  return result.done ? { _tag: "eof" } : result.value;
};

export const settleWithoutWaiting = (promise: PromiseLike<unknown> | undefined): void => {
  if (promise === undefined) return;
  void Promise.resolve(promise).then(
    () => undefined,
    () => undefined,
  );
};

export const parseShellExit = (line: string, lastStatus: number): number | undefined => {
  const match = EXIT_LINE.exec(line);
  if (match === null) return undefined;
  if (match[1] === undefined) return lastStatus;
  const requested = Number.parseInt(match[1], 10);
  return ((requested % 256) + 256) % 256;
};

export interface HostShellReplPorts {
  readonly writeStdout: (chunk: string | Uint8Array) => void;
  readonly writeStderr: (chunk: string | Uint8Array) => void;
  readonly prompt: (initial?: string) => void;
  readonly close: () => void;
}

/** Guard every terminal write and prompt against session teardown. */
export const makeHostShellReplPorts = (io: ShellReplIO): HostShellReplPorts => {
  let open = true;
  return {
    writeStdout: (chunk) => {
      if (open) io.writeStdout(chunk);
    },
    writeStderr: (chunk) => {
      if (open) io.writeStderr(chunk);
    },
    prompt: (initial) => {
      if (!open) return;
      if (initial === undefined) io.prompt?.();
      else io.prompt?.(initial);
    },
    close: () => {
      if (!open) return;
      open = false;
      io.close?.();
    },
  };
};
