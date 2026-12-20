import { REDACTED } from "@lando/sdk/secrets";

export type Source = "stdout" | "stderr";
export type Write = { readonly source: Source; readonly bytes: Buffer };
type Step = Write & { readonly barrierAfter: boolean; readonly keep: boolean };

export const sentinel = Buffer.from(REDACTED);

const mulberry32 = (seed: number) => {
  let state = seed >>> 0;
  return (limit: number): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let drawn = state;
    drawn = Math.imul(drawn ^ (drawn >>> 15), drawn | 1);
    drawn ^= drawn + Math.imul(drawn ^ (drawn >>> 7), drawn | 61);
    return Math.floor((((drawn ^ (drawn >>> 14)) >>> 0) / 4_294_967_296) * limit);
  };
};

export const generate = (seed: number, barriers: boolean) => {
  const draw = mulberry32(seed);
  const substring = `S${draw(173)}雪!?🦋`;
  const token = `W${draw(191)}:${draw(193)}Ж`;
  const values = { substring: [substring], wholeToken: [token] };
  const source = (): Source => (draw(2) === 0 ? "stdout" : "stderr");
  const steps: Step[] = [];
  const singleWriteOracle: Write[] = [];

  for (let index = 0; index < 12; index += 1) {
    const value = index % 2 === 0 ? substring : token;
    const before: Write = {
      source: source(),
      // A whole token follows either a raw separator or an actual barrier after a nonboundary.
      bytes: Buffer.from([0xff, 65 + index, barriers ? 120 : 33]),
    };
    const after: Write = { source: source(), bytes: Buffer.from(`!${index};`) };
    steps.push({ ...before, keep: true, barrierAfter: barriers && value === token });

    const bytes = Buffer.from(value);
    let writer = source();
    singleWriteOracle.push(before, { source: writer, bytes: sentinel }, after);
    for (let offset = 0; offset < bytes.length; ) {
      const end = Math.min(offset + 1 + draw(4), bytes.length);
      steps.push({
        source: writer,
        bytes: bytes.subarray(offset, end),
        keep: false,
        barrierAfter: barriers && (draw(4) === 0 || (index === 0 && offset === 0)),
      });
      offset = end;
      writer = writer === "stderr" ? "stdout" : "stderr";
    }
    steps.push({ ...after, keep: true, barrierAfter: barriers && draw(3) === 0 });
  }

  const context = `seed=${seed} values=${JSON.stringify(values)} steps(hex)=${JSON.stringify(
    steps.map(({ source, bytes, barrierAfter }) => [source, bytes.toString("hex"), barrierAfter]),
  )}`;
  return { values, steps, singleWriteOracle, context };
};

export const bytesOf = (writes: readonly Write[]) => Buffer.concat(writes.map(({ bytes }) => bytes));
