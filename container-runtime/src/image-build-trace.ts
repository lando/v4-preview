type ProtoField = {
  readonly number: number;
  /** Set only for varint fields. */
  readonly value?: number;
  /** Set only for length-delimited fields. */
  readonly bytes?: Uint8Array;
};

/**
 * Minimal protobuf wire walk over varint and length-delimited fields; fixed-width
 * fields are skipped. Malformed input yields no fields, never a throw, so a trace
 * frame this build does not understand degrades to no output.
 */
const protoFields = (bytes: Uint8Array): ReadonlyArray<ProtoField> => {
  const fields: ProtoField[] = [];
  let offset = 0;
  const varint = (): number | undefined => {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      const byte = bytes[offset];
      if (byte === undefined) return undefined;
      offset += 1;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
    }
    return undefined;
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (tag === undefined || tag === 0) return [];
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      const value = varint();
      if (value === undefined) return [];
      fields.push({ number, value });
    } else if (wire === 2) {
      const length = varint();
      if (length === undefined || offset + length > bytes.length) return [];
      fields.push({ number, bytes: bytes.subarray(offset, offset + length) });
      offset += length;
    } else if (wire === 1 || wire === 5) {
      const width = wire === 1 ? 8 : 4;
      if (offset + width > bytes.length) return [];
      offset += width;
    } else {
      return [];
    }
  }
  return fields;
};

const bytesOf = (fields: ReadonlyArray<ProtoField>, number: number): Uint8Array | undefined =>
  fields.find((field) => field.number === number)?.bytes;

/** A Dockerfile instruction, as opposed to BuildKit's own `[internal]` and export work. */
const INSTRUCTION = /^\[(?:(?<stage>\S+) )?\s*(?<step>\d+)\/(?<steps>\d+)\] (?<text>.+)$/su;

export interface BuildKitTraceReader {
  readonly read: (aux: string) => ReadonlyArray<string>;
  /** Output of steps the trace never reported as finished. */
  readonly end: () => ReadonlyArray<string>;
}

/**
 * Reads the output text of one BuildKit (`version=2`) build. Progress arrives as
 * `moby.buildkit.trace` frames whose `aux` is a base64 `StatusResponse`: `vertexes` = 1
 * (`digest` = 1, `name` = 3, `started` = 5, `completed` = 6, `error` = 7) and `logs` = 3 (`vertex` = 1,
 * `stream` = 3, `msg` = 4).
 *
 * Each instruction is reported once, when it starts. `ownInstructions` are the `COPY` and `RUN`
 * instructions of a build Lando wrote. They replace BuildKit's text, which expands the image's
 * environment, and nothing else in that build is reported. Their positions count from the end because
 * the instructions Lando or a base's `ONBUILD` adds come first.
 *
 * `onInstructionFailed` receives BuildKit's own text of each instruction that failed.
 *
 * BuildKit cuts log messages at arbitrary bytes and runs stages side by side, so each step's output is
 * held until its line is complete. Otherwise two steps could share a line, and a secret split across
 * messages could be separated by another step's text and escape masking.
 */
export const makeBuildKitTraceReader = (
  ownInstructions?: ReadonlyArray<string>,
  onInstructionFailed?: (text: string) => void,
): BuildKitTraceReader => {
  const utf8 = new TextDecoder();
  const announced = new Set<string>();
  const open = new Map<string, { readonly vertex: string; readonly decoder: TextDecoder; line: string }>();
  const announce = (vertex: string, name: string): ReadonlyArray<string> => {
    const { stage, step, steps, text } = INSTRUCTION.exec(name)?.groups ?? {};
    if (announced.has(vertex) || text === undefined) return [];
    announced.add(vertex);
    const instruction =
      ownInstructions === undefined ? text : ownInstructions.at(Number(step) - Number(steps) - 1);
    if (instruction === undefined) return [];
    return [`Step ${stage === undefined ? "" : `${stage} `}${step}/${steps} : ${instruction}\n`];
  };
  const close = (vertex?: string): ReadonlyArray<string> =>
    [...open].flatMap(([key, output]) => {
      if (vertex !== undefined && output.vertex !== vertex) return [];
      open.delete(key);
      const rest = output.line + output.decoder.decode();
      return rest === "" ? [] : [`${rest}\n`];
    });
  const log = (fields: ReadonlyArray<ProtoField>): ReadonlyArray<string> => {
    const vertex = utf8.decode(bytesOf(fields, 1));
    const key = `${vertex}:${fields.find((field) => field.number === 3)?.value}`;
    const output = open.get(key) ?? { vertex, decoder: new TextDecoder(), line: "" };
    open.set(key, output);
    const text = output.line + output.decoder.decode(bytesOf(fields, 4), { stream: true });
    const end = text.lastIndexOf("\n") + 1;
    output.line = text.slice(end);
    return end === 0 ? [] : [text.slice(0, end)];
  };
  return {
    read: (aux) => {
      const fields = protoFields(Buffer.from(aux, "base64"));
      const messages = (number: number) =>
        fields.flatMap((field) =>
          field.number === number && field.bytes !== undefined ? [protoFields(field.bytes)] : [],
        );
      const vertexes = messages(1).map((vertex) => ({
        digest: utf8.decode(bytesOf(vertex, 1)),
        name: utf8.decode(bytesOf(vertex, 3)),
        started: bytesOf(vertex, 5) !== undefined,
        completed: bytesOf(vertex, 6) !== undefined,
        failed: bytesOf(vertex, 7) !== undefined,
      }));
      for (const { name, failed } of vertexes) {
        const text = failed ? INSTRUCTION.exec(name)?.groups?.text : undefined;
        if (text !== undefined) onInstructionFailed?.(text);
      }
      // One frame can start a step, carry its last output, and finish it.
      return [
        ...vertexes.flatMap(({ digest, name, started }) => (started ? announce(digest, name) : [])),
        ...messages(3).flatMap(log),
        ...vertexes.flatMap(({ digest, completed }) => (completed ? close(digest) : [])),
      ];
    },
    end: () => close(),
  };
};
