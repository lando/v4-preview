import { describe, expect, test } from "bun:test";
import { LIVE_PAYLOAD_HOLD_MILLIS, createAttributedPayload } from "@lando/redaction/attributed-payload";

type Source = "stdout" | "stderr";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const record = (values: ReadonlyArray<string>) => {
  const emitted: Array<{ readonly source: Source; readonly bytes: Uint8Array }> = [];
  let now = 0;
  const payload = createAttributedPayload<Source>(
    () => values,
    (source, bytes) => emitted.push({ source, bytes }),
    { timeBound: { maxHeldMillis: LIVE_PAYLOAD_HOLD_MILLIS, now: () => now } },
  );
  return {
    payload,
    emitted,
    advance: (millis: number) => {
      now += millis;
    },
    // One ordered record of what each source received, merging adjacent runs on one source.
    transcript: (): Array<[Source, string]> => {
      const runs: Array<[Source, string]> = [];
      for (const { source, bytes } of emitted) {
        const last = runs.at(-1);
        if (last?.[0] === source) last[1] += decoder.decode(bytes);
        else runs.push([source, decoder.decode(bytes)]);
      }
      return runs;
    },
  };
};

describe("createAttributedPayload", () => {
  test("the live payload hold is 500 ms", () => {
    expect(LIVE_PAYLOAD_HOLD_MILLIS).toBe(500);
  });

  const barrierRows: ReadonlyArray<{
    readonly continuation: string;
    readonly expected: Array<[Source, string]>;
  }> = [
    {
      continuation: "secret\n",
      expected: [
        ["stdout", "M[redacted]"],
        ["stderr", "\n"],
      ],
    },
    {
      continuation: "other\n",
      expected: [
        ["stdout", "M[redacted]"],
        ["stderr", "other\n"],
      ],
    },
  ];

  test.each(barrierRows)(
    "a barrier masks a held prefix at the source where it began and never releases it ($continuation)",
    ({ continuation, expected }) => {
      const { payload, transcript } = record(["split-secret"]);

      payload.write("stdout", encoder.encode("Msplit-"));
      payload.barrier();
      payload.write("stderr", encoder.encode(continuation));
      payload.flush();

      expect(transcript()).toEqual(expected);
    },
  );

  test("masks a value split between sources and emits the sentinel where the match began", () => {
    const { payload, transcript } = record(["split-secret"]);

    payload.write("stdout", encoder.encode("Msplit-"));
    payload.write("stderr", encoder.encode("secret\n"));
    payload.flush();

    expect(transcript()).toEqual([
      ["stdout", "M[redacted]"],
      ["stderr", "\n"],
    ]);
  });

  test("returns a released tail to its sources in the order they wrote it", () => {
    const { payload, transcript } = record(["split-secret"]);

    payload.write("stdout", encoder.encode("out1:"));
    payload.write("stderr", encoder.encode("err1:"));
    payload.write("stdout", encoder.encode("spl"));
    payload.write("stderr", encoder.encode("it-"));
    payload.write("stdout", encoder.encode("other"));
    payload.write("stderr", encoder.encode("err2"));
    payload.flush();

    expect(transcript()).toEqual([
      ["stdout", "out1:"],
      ["stderr", "err1:"],
      ["stdout", "spl"],
      ["stderr", "it-"],
      ["stdout", "other"],
      ["stderr", "err2"],
    ]);
  });

  test("holds a possible prefix until flush and then releases it to its source", () => {
    const { payload, transcript } = record(["topsecret"]);

    payload.write("stderr", encoder.encode("safe-top"));
    expect(transcript()).toEqual([["stderr", "safe-"]]);

    payload.flush();
    expect(transcript()).toEqual([["stderr", "safe-top"]]);
  });

  test("passes invalid UTF-8 and escape bytes through exactly", () => {
    const { payload, emitted } = record(["topsecret"]);
    const bytes = new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0xff, 0xfe, 0x80, 0x0a]);

    payload.write("stdout", bytes);
    payload.flush();

    expect(emitted).toEqual([{ source: "stdout", bytes }]);
  });

  test("emits owned bytes that carry none of the masked input", () => {
    const { payload, emitted } = record(["topsecret"]);

    payload.write("stdout", Buffer.from("visible topsecret visible"));
    payload.flush();

    for (const { bytes } of emitted) {
      expect(bytes.byteOffset).toBe(0);
      expect(bytes.buffer.byteLength).toBe(bytes.length);
    }
    expect(emitted.map(({ bytes }) => decoder.decode(bytes)).join("")).toBe("visible [redacted] visible");
  });

  test("keeps a held tail intact when the caller reuses its chunk buffer", () => {
    const { payload, transcript } = record(["split-secret"]);
    const chunk = Buffer.from("split-");

    payload.write("stdout", chunk);
    chunk.fill(0x41);
    payload.write("stdout", encoder.encode("other"));
    payload.flush();

    expect(transcript()).toEqual([["stdout", "split-other"]]);
  });

  test("expires a short held tail as written once the hold deadline passes", () => {
    const { payload, transcript, advance } = record(["dH-secret-value"]);

    payload.write("stdout", encoder.encode("started"));
    expect(transcript()).toEqual([["stdout", "starte"]]);
    expect(payload.deadline()).toBe(LIVE_PAYLOAD_HOLD_MILLIS);

    advance(LIVE_PAYLOAD_HOLD_MILLIS - 1);
    payload.expire();
    expect(transcript()).toEqual([["stdout", "starte"]]);

    advance(1);
    payload.expire();
    expect(transcript()).toEqual([["stdout", "started"]]);
    expect(payload.deadline()).toBeUndefined();
  });

  test("a secret completing after a short raw expiry stays masked", () => {
    const { payload, transcript, advance } = record(["dH-secret-value"]);

    payload.write("stdout", encoder.encode("started"));
    advance(LIVE_PAYLOAD_HOLD_MILLIS);
    payload.expire();
    payload.write("stderr", encoder.encode("H-secret-value\n"));
    payload.flush();

    expect(transcript()).toEqual([
      ["stdout", "started[redacted]"],
      ["stderr", "\n"],
    ]);
  });

  test("expires a longer held prefix masked, at the source where it began", () => {
    const { payload, transcript, advance } = record(["split-secret"]);

    payload.write("stdout", encoder.encode("Msplit-"));
    advance(LIVE_PAYLOAD_HOLD_MILLIS);
    payload.expire();
    expect(transcript()).toEqual([["stdout", "M[redacted]"]]);

    payload.write("stderr", encoder.encode("secret\n"));
    payload.flush();
    expect(transcript()).toEqual([
      ["stdout", "M[redacted]"],
      ["stderr", "\n"],
    ]);
  });

  test("extending a hold does not move its deadline", () => {
    const { payload, transcript, advance } = record(["split-secret"]);

    payload.write("stdout", encoder.encode("spl"));
    advance(400);
    payload.write("stdout", encoder.encode("it-"));
    expect(payload.deadline()).toBe(LIVE_PAYLOAD_HOLD_MILLIS);

    advance(100);
    payload.expire();
    expect(transcript()).toEqual([["stdout", "[redacted]"]]);
  });

  test("bytes extending a committed hold get their own deadline", () => {
    const { payload, transcript, advance } = record(["split-secret"]);

    payload.write("stdout", encoder.encode("spl"));
    advance(LIVE_PAYLOAD_HOLD_MILLIS);
    payload.expire();
    expect(transcript()).toEqual([["stdout", "spl"]]);

    advance(400);
    payload.write("stdout", encoder.encode("i"));
    expect(payload.deadline()).toBe(400 + LIVE_PAYLOAD_HOLD_MILLIS + LIVE_PAYLOAD_HOLD_MILLIS);
    payload.expire();
    expect(transcript()).toEqual([["stdout", "spl"]]);

    advance(LIVE_PAYLOAD_HOLD_MILLIS);
    payload.expire();
    expect(transcript()).toEqual([["stdout", "spl[redacted]"]]);
  });

  test("a barrier still commits a short held prefix masked, never raw", () => {
    const { payload, transcript, advance } = record(["dH-secret-value"]);

    payload.write("stdout", encoder.encode("started"));
    advance(LIVE_PAYLOAD_HOLD_MILLIS);
    payload.barrier();
    expect(transcript()).toEqual([["stdout", "starte[redacted]"]]);
    expect(payload.deadline()).toBeUndefined();
  });
});
