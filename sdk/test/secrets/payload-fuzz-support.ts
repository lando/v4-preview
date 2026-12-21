export type Chunk = { readonly bytes: Buffer; readonly after: "write" | "boundary" | "expire" | "barrier" };
export type Values = { readonly substring: readonly string[]; readonly wholeToken: readonly string[] };

export const mulberry32 = (seed: number) => {
  let state = seed >>> 0;
  return (limit: number): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let drawn = state;
    drawn = Math.imul(drawn ^ (drawn >>> 15), drawn | 1);
    drawn ^= drawn + Math.imul(drawn ^ (drawn >>> 7), drawn | 61);
    return Math.floor((((drawn ^ (drawn >>> 14)) >>> 0) / 4_294_967_296) * limit);
  };
};

export const chunk = (bytes: string | Buffer, after: Chunk["after"] = "write"): Chunk => ({
  bytes: Buffer.from(bytes),
  after,
});

export const replay = (seed: number, values: Values, steps: readonly Chunk[]) =>
  `seed=${seed} values=${JSON.stringify(values)} steps(hex)=${JSON.stringify(
    steps.map(({ bytes, after }) => [bytes.toString("hex"), after]),
  )}`;

export const generated = (seed: number) => {
  const draw = mulberry32(seed);
  const base = `Q${draw(173)}é`;
  const affix = draw(2) === 0 ? "!?🦋" : "\t雪";
  const token = `W${draw(191)}:${draw(193)}Ж`;
  const values: Values = {
    substring: [base, base + affix, affix + base],
    wholeToken: [token, `${token}!${base}`, `${token}~`],
  };
  const fragments = [...values.substring, ...values.wholeToken].map((value) => Buffer.from(value));
  const input = Buffer.concat(
    Array.from({ length: 18 }, () => {
      const fragment = fragments[draw(fragments.length)];
      if (fragment === undefined) throw new RangeError("Missing generated payload fragment");
      switch (draw(5)) {
        case 0:
          return fragment.subarray(0, draw(fragment.length));
        case 1:
          return fragment.subarray(draw(fragment.length));
        case 2:
          return Buffer.from([0xff, draw(256), 0x00, 0x80]);
        case 3:
          return Buffer.from(draw(2) === 0 ? "filler" : "\n!");
        default:
          return fragment;
      }
    }),
  );
  const steps: Chunk[] = [];
  for (let offset = 0; offset < input.length; ) {
    const end = offset + 1 + draw(12);
    const after = (["write", "write", "boundary", "expire", "barrier"] as const)[draw(5)];
    steps.push(chunk(input.subarray(offset, end), after));
    if (draw(5) === 0) steps.push(chunk(""));
    offset = end;
  }
  return { values, input, steps, token, base };
};
