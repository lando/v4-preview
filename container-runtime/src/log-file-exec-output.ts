import { ProviderInternalError } from "@lando/sdk/errors";
import type { Redactor } from "@lando/sdk/secrets";
import type { ProviderError } from "@lando/sdk/services";
import { redactString } from "./redact.ts";

import { type StreamBytes, makeAttachDecoder } from "./streams.ts";

type OutputMode = "unknown" | "raw" | "framed";

export type HelperExecOutput =
  | { readonly kind: "stdout"; readonly payload: StreamBytes }
  | { readonly kind: "error"; readonly error: ProviderError };

const decoder = new TextDecoder();

const stderrFrameError = (
  providerId: string,
  payload: StreamBytes,
  redactor: Redactor,
): ProviderInternalError =>
  new ProviderInternalError({
    providerId,
    operation: "logFileAccess",
    message: "Log helper wrote to stderr.",
    details: redactString(decoder.decode(payload), redactor),
    remediation:
      "Re-run the command after checking provider logs; if it persists, report the internal provider error.",
  });

export const makeHelperExecOutputDecoder = (providerId: string, redactor: Redactor) => {
  const decodeAttach = makeAttachDecoder();
  let mode: OutputMode = "unknown";

  return (chunk: StreamBytes): ReadonlyArray<HelperExecOutput> => {
    if (chunk.length === 0) return [];
    if (mode === "raw") return [{ kind: "stdout", payload: chunk }];
    if (mode === "unknown") mode = chunk[0] === 1 || chunk[0] === 2 ? "framed" : "raw";
    if (mode === "raw") return [{ kind: "stdout", payload: chunk }];

    return decodeAttach
      .feed(chunk)
      .map((frame) =>
        frame.stream === "stdout"
          ? { kind: "stdout", payload: frame.payload }
          : { kind: "error", error: stderrFrameError(providerId, frame.payload, redactor) },
      );
  };
};
