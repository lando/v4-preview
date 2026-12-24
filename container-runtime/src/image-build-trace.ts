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

/** The position of a Dockerfile instruction, as opposed to BuildKit's own `[internal]` and export work. */
const INSTRUCTION_POSITION = /^\[\s*(\d+)\/(\d+)\] /u;

/**
 * Reads the output text of one BuildKit (`version=2`) build. Progress arrives as
 * `moby.buildkit.trace` frames whose `aux` is a base64 `StatusResponse`: `vertexes` = 1
 * (`digest` = 1, `name` = 3, `started` = 5) and `logs` = 3 (`vertex` = 1, `stream` = 3, `msg` = 4).
 *
 * `instructions` are the build's own `COPY` and `RUN` instructions. Each is reported once, when it
 * starts, in the classic builder's `Step` form. The text comes from here because BuildKit's vertex
 * name expands the image's environment, which could put a value from it on screen. Positions count from the
 * end because the instructions Lando or a base's `ONBUILD` adds come first and are not reported.
 *
 * BuildKit repeats a vertex on every state change and cuts log messages at arbitrary bytes, so the
 * reader keeps the announced vertices and one decoder per vertex and stream.
 */
export const makeBuildKitTraceReader = (
  instructions: ReadonlyArray<string>,
): ((aux: string) => ReadonlyArray<string>) => {
  const utf8 = new TextDecoder();
  const announced = new Set<string>();
  const decoders = new Map<string, TextDecoder>();
  const vertexOutput = (fields: ReadonlyArray<ProtoField>): ReadonlyArray<string> => {
    const digest = utf8.decode(bytesOf(fields, 1));
    const position = INSTRUCTION_POSITION.exec(utf8.decode(bytesOf(fields, 3)));
    if (bytesOf(fields, 5) === undefined || announced.has(digest) || position === null) return [];
    announced.add(digest);
    const [, step, steps] = position;
    const instruction = instructions.at(Number(step) - Number(steps) - 1);
    return instruction === undefined ? [] : [`Step ${step}/${steps} : ${instruction}\n`];
  };
  const logOutput = (fields: ReadonlyArray<ProtoField>): ReadonlyArray<string> => {
    const message = bytesOf(fields, 4);
    if (message === undefined) return [];
    const stream = fields.find((field) => field.number === 3)?.value;
    const key = `${utf8.decode(bytesOf(fields, 1))}:${stream}`;
    const decoder = decoders.get(key) ?? new TextDecoder();
    decoders.set(key, decoder);
    const text = decoder.decode(message, { stream: true });
    return text === "" ? [] : [text];
  };
  return (aux) =>
    protoFields(Buffer.from(aux, "base64")).flatMap(({ number, bytes }) => {
      if (bytes === undefined) return [];
      if (number === 1) return vertexOutput(protoFields(bytes));
      return number === 3 ? logOutput(protoFields(bytes)) : [];
    });
};
