export class FrameDecodeError extends Error {
  override readonly name = "FrameDecodeError";
}

const textDecoder = new TextDecoder();

export const readJsonFrame = (
  raw: Uint8Array,
): {
  readonly version: number;
  readonly data: unknown;
  readonly writtenBy: unknown;
} => {
  let envelope: unknown;
  try {
    envelope = JSON.parse(textDecoder.decode(raw));
  } catch (cause) {
    throw new FrameDecodeError(`State envelope is not valid JSON: ${String(cause)}`);
  }
  if (
    typeof envelope !== "object" ||
    envelope === null ||
    !("version" in envelope) ||
    typeof envelope.version !== "number" ||
    !Number.isInteger(envelope.version) ||
    !("data" in envelope)
  ) {
    throw new FrameDecodeError("Malformed state envelope.");
  }
  return {
    version: envelope.version,
    data: envelope.data,
    writtenBy: "writtenBy" in envelope ? envelope.writtenBy : undefined,
  };
};
