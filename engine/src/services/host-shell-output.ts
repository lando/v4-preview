import { createAttributedPayload } from "@lando/redaction/attributed-payload";
import type { TieredRedactionValues } from "@lando/sdk/secrets";

export type HostShellOutputChannel = "stdout" | "stderr";

const CAPTURE_LIMIT = 65_536;

interface Capture {
  readonly chunks: Uint8Array[];
  remaining: number;
}

export interface HostShellOutput {
  readonly write: (channel: HostShellOutputChannel, chunk: Uint8Array) => void;
  readonly flush: () => void;
  readonly lastEmittedByte: () => number | undefined;
  readonly capturedText: (channel: HostShellOutputChannel) => string;
}

/** The terminal shows both streams together, so one payload stream matches across them. */
export const createHostShellOutput = (options: {
  readonly getValues: () => Iterable<string> | TieredRedactionValues;
  readonly emit: (channel: HostShellOutputChannel, bytes: Uint8Array) => void;
}): HostShellOutput => {
  const captures: Record<HostShellOutputChannel, Capture> = {
    stdout: { chunks: [], remaining: CAPTURE_LIMIT },
    stderr: { chunks: [], remaining: CAPTURE_LIMIT },
  };
  let lastByte: number | undefined;

  const payload = createAttributedPayload<HostShellOutputChannel>(options.getValues, (channel, bytes) => {
    const capture = captures[channel];
    if (capture.remaining > 0) {
      const kept = bytes.subarray(0, capture.remaining);
      capture.chunks.push(kept);
      capture.remaining -= kept.length;
    }
    lastByte = bytes[bytes.length - 1];
    options.emit(channel, bytes);
  });

  return {
    write: payload.write,
    flush: payload.flush,
    lastEmittedByte: () => lastByte,
    capturedText: (channel) => Buffer.concat(captures[channel].chunks).toString("utf8"),
  };
};
