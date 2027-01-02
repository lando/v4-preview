import { describe, expect, test } from "bun:test";
import { REDACTED, type TieredRedactionValues, createPayloadRedactor } from "@lando/sdk/secrets";

const encoder = new TextEncoder();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("payload byte redaction", () => {
  test("whole-token output is invariant across every two- and three-chunk split", () => {
    const values = { substring: [], wholeToken: ["wordpress"] };
    const input = encoder.encode("PASSWORD=wordpress\nwordpress-seo\n");
    for (let first = 0; first <= input.length; first += 1) {
      for (let second = first; second <= input.length; second += 1) {
        const redactor = createPayloadRedactor(() => values);
        const chunks = [
          redactor.write(input.subarray(0, first)),
          redactor.write(input.subarray(first, second)),
          redactor.write(input.subarray(second)),
          redactor.flush(),
        ];
        expect(decode(new Uint8Array(chunks.flatMap((chunk) => [...chunk])))).toBe(
          "PASSWORD=[redacted]\nwordpress-seo\n",
        );
      }
    }
  });

  test("a held prefix survives the caller reusing its Buffer before the next write", () => {
    const redactor = createPayloadRedactor(() => ["split-secret"]);
    const chunk = Buffer.from("split-");

    const first = redactor.write(chunk);
    chunk.fill(0x41);
    const rest = [redactor.write(encoder.encode("secret")), redactor.flush()];

    expect(decode(first)).toBe("");
    expect(rest.map(decode).join("")).toBe(REDACTED);
  });

  test.each(["x", "\u00a0", "/", "[redacted]"])(
    "raw left context survives empty writes and registrations: %s",
    (prefix) => {
      let values: TieredRedactionValues = { substring: [], wholeToken: [] };
      const redactor = createPayloadRedactor(() => values);
      const first = redactor.write(encoder.encode(prefix));
      redactor.write(new Uint8Array(0));
      values = { substring: [], wholeToken: ["foo"] };
      const output = redactor.write(encoder.encode("foo!"));
      expect(decode(first)).toBe(prefix);
      expect(decode(output)).toBe(prefix === "[redacted]" ? "[redacted]!" : "foo!");
    },
  );

  test("whole-token values await lookahead and upgrade held tails to substring", () => {
    let values: TieredRedactionValues = { substring: [], wholeToken: ["foo"] };
    const redactor = createPayloadRedactor(() => values);
    const first = redactor.write(encoder.encode("foo"));
    values = { substring: ["foo"], wholeToken: ["foo"] };
    const output = redactor.write(encoder.encode("bar!"));
    expect(first.length).toBe(0);
    expect(decode(output)).toBe("[redacted]bar!");
  });

  test("whole-token EOF and covered overlaps use raw neighbours", () => {
    const values = { substring: ["ab"], wholeToken: ["bc", "foo"] };
    const redactor = createPayloadRedactor(() => values);
    const chunks = [
      redactor.write(encoder.encode("ab")),
      redactor.write(encoder.encode("c foo")),
      redactor.flush(),
    ];
    expect(chunks.map(decode).join("")).toBe("[redacted]c [redacted]");
  });

  test("masks a secret amid invalid bytes at every split position", () => {
    // Given
    const values = ["hunter22"];
    const input = new Uint8Array([255, ...encoder.encode("hunter22"), 0, 128]);
    const expected = new Uint8Array([255, ...encoder.encode(REDACTED), 0, 128]);
    for (let split = 0; split <= input.length; split += 1) {
      const redactor = createPayloadRedactor(() => values);
      // When
      const chunks = [
        redactor.write(input.subarray(0, split)),
        redactor.write(new Uint8Array(0)),
        redactor.write(input.subarray(split)),
        redactor.flush(),
      ];
      // Then
      expect(new Uint8Array(chunks.flatMap((chunk) => [...chunk]))).toEqual(expected);
    }
  });
  test("emits safe bytes immediately and holds only a proper secret prefix", () => {
    // Given
    const values = ["hunter22"];
    const redactor = createPayloadRedactor(() => values);
    // When
    const first = redactor.write(encoder.encode("safe hun"));
    const second = redactor.write(encoder.encode("ter22 tail"));
    // Then
    expect(decode(first)).toBe("safe ");
    expect(decode(second)).toBe(`${REDACTED} tail`);
  });

  test("chooses the longest nested match across a chunk boundary", () => {
    // Given
    const values = ["abc", "abcdef", "bcd"];
    const redactor = createPayloadRedactor(() => values);
    // When
    const first = redactor.write(encoder.encode("abc"));
    const second = redactor.write(encoder.encode("def!"));
    // Then
    expect(first.length).toBe(0);
    expect(decode(second)).toBe(`${REDACTED}!`);
  });

  test("handles overlapping matches without masking replacement bytes", () => {
    // Given
    const values = ["aba", "bab", "redacted"];
    const redactor = createPayloadRedactor(() => values);
    // When
    const output = redactor.write(encoder.encode("ababa!"));
    // Then
    expect(decode(output)).toBe(`${REDACTED}!`);
  });

  test("matches UTF-8 secrets split in the middle of a codepoint", () => {
    // Given
    const values = ["€秘密"];
    const bytes = encoder.encode(values[0]);
    const redactor = createPayloadRedactor(() => values);
    // When
    const first = redactor.write(bytes.subarray(0, 2));
    const second = redactor.write(bytes.subarray(2));
    // Then
    expect(first.length).toBe(0);
    expect(decode(second)).toBe(REDACTED);
  });

  test("flushes incomplete matches and completes shorter matches at EOF", () => {
    // Given
    const values = ["abcdef", "abc"];
    const incomplete = createPayloadRedactor(() => values);
    const complete = createPayloadRedactor(() => values);
    incomplete.write(encoder.encode("ab"));
    complete.write(encoder.encode("abc"));
    // When
    const tail = incomplete.flush();
    const masked = complete.flush();
    // Then
    expect(decode(tail)).toBe("ab");
    expect(decode(masked)).toBe(REDACTED);
    expect(complete.flush().length).toBe(0);
  });

  test("refreshes values registered mid-stream including the held tail", () => {
    // Given
    let values = ["hunter22"];
    const redactor = createPayloadRedactor(() => values);
    redactor.write(encoder.encode("hun"));
    values = ["hunter22", "hunted", "new-secret"];
    // When
    const output = redactor.write(encoder.encode("ted new-secret!"));
    // Then
    expect(decode(output)).toBe(`${REDACTED} ${REDACTED}!`);
  });

  test("preserves arbitrary bytes and empty chunks without pattern rewriting", () => {
    // Given
    const values: string[] = [];
    const redactor = createPayloadRedactor(() => values);
    const input = new Uint8Array([...encoder.encode("PASSWORD=public\n"), 255, 0, 128]);
    // When
    const empty = redactor.write(new Uint8Array(0));
    const output = redactor.write(input);
    // Then
    expect(empty.length).toBe(0);
    expect(output).toEqual(input);
  });

  test("passes chunks through untouched with no registered secrets", () => {
    // Given
    const redactor = createPayloadRedactor(() => []);
    const input = Uint8Array.of(0xff, 0x00, 0x80, 0x0a);

    // When
    const output = redactor.write(input);

    // Then
    expect(output).toEqual(input);
    expect(redactor.flush().length).toBe(0);
  });
});

describe("payload expiry for a live surface", () => {
  test("commits a held prefix as masked and keeps the matcher state", () => {
    // Given a registered value whose newline is withheld with its prefix.
    const values = ["left\nright"];
    const redactor = createPayloadRedactor(() => values);
    // When the caller's clock runs out before the continuation arrives.
    const first = redactor.write(encoder.encode("before left\n"));
    expect(redactor.holdsPending()).toBe(true);
    expect(redactor.retainedBytes()).toBe(encoder.encode("left\n").length);
    const expiry = redactor.expire();
    // Then the prefix is committed masked, including the held newline.
    expect(decode(first)).toBe("before ");
    expect(decode(expiry.bytes)).toBe(REDACTED);
    expect(expiry.heldNewline).toBe(true);
    expect(redactor.holdsPending()).toBe(false);
    // When the value completes after the commit.
    const rest = redactor.write(encoder.encode("right after\n"));
    // Then only the uncovered continuation flows.
    expect(decode(rest)).toBe(" after\n");
    expect(decode(redactor.flush())).toBe("");
  });

  test("flows a divergent continuation after the commit", () => {
    // Given a held proper prefix.
    const values = ["secret"];
    const redactor = createPayloadRedactor(() => values);
    expect(decode(redactor.write(encoder.encode("before sec")))).toBe("before ");
    // When expiry commits the prefix and unrelated bytes follow.
    expect(redactor.expire().heldNewline).toBe(false);
    // Then the unrelated continuation is not swallowed.
    expect(decode(redactor.write(encoder.encode("tion")))).toBe("tion");
  });

  test("reports no newline and emits nothing when the region is already covered", () => {
    // Given a committed prefix.
    const values = ["secret"];
    const redactor = createPayloadRedactor(() => values);
    redactor.write(encoder.encode("sec"));
    expect(redactor.expire()).toEqual({ bytes: encoder.encode(REDACTED), heldNewline: false });
    // When expiry runs again before any new bytes arrive.
    const again = redactor.expire();
    // Then nothing is emitted twice.
    expect(again.bytes.length).toBe(0);
    expect(again.heldNewline).toBe(false);
  });
});

describe("payload expiry with a raw short-prefix allowance", () => {
  test("releases a short held prefix as written and masks a later completion", () => {
    // Given a prompt ending in the first character of a registered value.
    const redactor = createPayloadRedactor(() => ["dH-secret-value"]);
    expect(decode(redactor.write(encoder.encode("started")))).toBe("starte");
    // When the live clock runs out.
    const expiry = redactor.expire({ rawPrefixUpToBytes: 4 });
    // Then the last character shows as written, not as a sentinel.
    expect(decode(expiry.bytes)).toBe("d");
    expect(redactor.holdsPending()).toBe(false);
    expect(redactor.redactions()).toBe(0);
    // When the value does complete in a later write, the rest stays masked.
    expect(decode(redactor.write(encoder.encode("H-secret-value\n")))).toBe(`${REDACTED}\n`);
    expect(decode(redactor.flush())).toBe("");
  });

  test("flows a divergent continuation after a raw release", () => {
    const redactor = createPayloadRedactor(() => ["dH-secret-value"]);
    redactor.write(encoder.encode("started"));
    redactor.expire({ rawPrefixUpToBytes: 4 });
    expect(decode(redactor.write(encoder.encode("one\n")))).toBe("one\n");
    expect(decode(redactor.flush())).toBe("");
  });

  test("fails closed past the allowance", () => {
    const redactor = createPayloadRedactor(() => ["split-secret"]);
    expect(decode(redactor.write(encoder.encode("before split")))).toBe("before ");
    const expiry = redactor.expire({ rawPrefixUpToBytes: 4 });
    expect(decode(expiry.bytes)).toBe(REDACTED);
    expect(decode(redactor.write(encoder.encode("-secret\n")))).toBe("\n");
  });

  test("never releases a complete registered value inside the prefix", () => {
    // "bc" is complete inside the held "abc", which only starts "abcd1234".
    const redactor = createPayloadRedactor(() => ["abcd1234", "bc"]);
    redactor.write(encoder.encode("xabc"));
    const expiry = redactor.expire({ rawPrefixUpToBytes: 4 });
    expect(decode(expiry.bytes)).toBe(REDACTED);
  });

  test("never releases a prefix once part of it was committed", () => {
    const redactor = createPayloadRedactor(() => ["split-secret"]);
    redactor.write(encoder.encode("spl"));
    expect(decode(redactor.expire({ rawPrefixUpToBytes: 4 }).bytes)).toBe("spl");
    // The extension is short, but it continues a committed prefix.
    redactor.write(encoder.encode("i"));
    const expiry = redactor.expire({ rawPrefixUpToBytes: 4 });
    expect(decode(expiry.bytes)).toBe(REDACTED);
    expect(decode(redactor.write(encoder.encode("t-secret\n")))).toBe("\n");
  });

  test("a value registered after the write blocks a raw release", () => {
    let values: readonly string[] = ["abcd1234"];
    const redactor = createPayloadRedactor(() => values);
    redactor.write(encoder.encode("xabc"));
    values = ["abcd1234", "bc"];
    const expiry = redactor.expire({ rawPrefixUpToBytes: 4 });
    expect(decode(expiry.bytes)).toBe(REDACTED);
  });

  test("never releases a whole-token value completed after a boundary inside the prefix", () => {
    // Given a held substring prefix with a surface boundary inside it, and a
    // whole-token value starting exactly at that boundary.
    const redactor = createPayloadRedactor(() => ({
      substring: ["zab1longsecret"],
      wholeToken: ["ab1"],
    }));
    redactor.write(encoder.encode("z"));
    redactor.boundary();
    redactor.write(encoder.encode("ab1"));
    // When the live clock runs out, the complete whole-token value blocks raw.
    expect(decode(redactor.expire({ rawPrefixUpToBytes: 4 }).bytes)).toBe(REDACTED);
  });

  test("fails closed when too little of a short value would remain undisclosed", () => {
    // A 5- or 6-byte value split after 4 bytes would disclose most of itself.
    for (const value of ["abcde", "abcdef"]) {
      const redactor = createPayloadRedactor(() => [value]);
      redactor.write(encoder.encode("abcd"));
      expect(decode(redactor.expire({ rawPrefixUpToBytes: 4 }).bytes)).toBe(REDACTED);
    }
    // Half of an 8-byte value may release: 4 bytes remain undisclosed.
    const half = createPayloadRedactor(() => ["abcdefgh"]);
    half.write(encoder.encode("abcd"));
    expect(decode(half.expire({ rawPrefixUpToBytes: 4 }).bytes)).toBe("abcd");
    // A one-character prompt tail releases for a 5-byte value, not a 4-byte one.
    const prompt = createPayloadRedactor(() => ["d1234"]);
    prompt.write(encoder.encode("started"));
    expect(decode(prompt.expire({ rawPrefixUpToBytes: 4 }).bytes)).toBe("d");
    const short = createPayloadRedactor(() => ["d123"]);
    short.write(encoder.encode("started"));
    expect(decode(short.expire({ rawPrefixUpToBytes: 4 }).bytes)).toBe(REDACTED);
  });

  test("a shorter candidate starting inside the prefix also bounds the release", () => {
    // "zab" begins a long value, but its tail begins a 5-byte one with only
    // 3 bytes left undisclosed.
    const redactor = createPayloadRedactor(() => ["zabc12345678", "ab123"]);
    redactor.write(encoder.encode("zab"));
    expect(decode(redactor.expire({ rawPrefixUpToBytes: 4 }).bytes)).toBe(REDACTED);
  });
});

describe("payload boundary where another surface wrote", () => {
  // "barrier" is what a surface does when other text is shown: commit a held prefix, then mark the boundary.
  const run = (steps: ReadonlyArray<string>, values: TieredRedactionValues): string => {
    const redactor = createPayloadRedactor(() => values);
    const out: Uint8Array[] = [];
    for (const step of steps) {
      if (step === "boundary") redactor.boundary();
      else if (step === "barrier") {
        out.push(redactor.expire().bytes);
        redactor.boundary();
      } else out.push(redactor.write(encoder.encode(step)));
    }
    out.push(redactor.flush());
    return decode(new Uint8Array(out.flatMap((chunk) => [...chunk])));
  };

  test("a whole-token value may start right after the boundary whatever byte came before", () => {
    const values = { substring: [], wholeToken: ["wordpress"] };

    expect(run(["prefix", "boundary", "wordpress\n"], values)).toBe(`prefix${REDACTED}\n`);
    expect(run(["prefix", "wordpress\n"], values)).toBe("prefixwordpress\n");
  });

  test("the boundary applies only at its own byte, not later in the chunk", () => {
    const values = { substring: [], wholeToken: ["wordpress"] };

    expect(run(["prefix", "boundary", "xwordpress\n"], values)).toBe("prefixxwordpress\n");
  });

  test("a held substring prefix keeps matching across the boundary", () => {
    const values = { substring: ["split-secret"], wholeToken: [] };

    expect(run(["split-", "boundary", "secret\n"], values)).toBe(`${REDACTED}\n`);
  });

  test.each(["boundary", "barrier"])("every %s inside a held prefix stays in effect", (mark) => {
    // "word" starts a match only because of the first mark; the second must not erase it.
    const values = { substring: [], wholeToken: ["wordpress"] };

    expect(run(["prefix", mark, "word", mark, "press\n"], values)).toBe(`prefix${REDACTED}\n`);
  });

  test.each([
    { steps: ["x word", "boundary", "wordpress\n"] },
    { steps: ["x word", "boundary", "wor", "dpress\n"] },
  ])("the boundary stays at its byte while a prefix held before it is retained: $steps", ({ steps }) => {
    // "word" is held as a possible start of "wordpress" when the boundary arrives. The
    // continuation diverges and releases it, and "wordpress" then starts right at the boundary.
    const values = { substring: [], wholeToken: ["wordpress"] };

    expect(run(steps, values)).toBe(`x word${REDACTED}\n`);
  });
});
