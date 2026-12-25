import { describe, expect, test } from "bun:test";
import {
  createLineStreamRedactor,
  createOutputLineRedactor,
  redactLineSequence,
} from "@lando/redaction/line-stream";
import { createLiveChannel } from "@lando/redaction/live-channel";
import { createRedactor } from "@lando/sdk/secrets";

const encoder = new TextEncoder();

const clock = () => {
  let current = 1_000;
  return {
    timeBound: { maxHeldMillis: 500, now: () => current },
    advance: (millis: number) => {
      current += millis;
    },
  };
};

const drain = (channel: {
  readonly queue: readonly { readonly chunk: string }[];
  readonly shift: () => void;
}): string[] => {
  const chunks: string[] = [];
  while (channel.queue.length > 0) {
    const head = channel.queue[0];
    if (head !== undefined) chunks.push(head.chunk);
    channel.shift();
  }
  return chunks;
};

describe("line continuation: a released Bearer introducer", () => {
  test("masks a Bearer token that arrives after its introducer was released", () => {
    // Given an introducer released fail-closed on the time bound.
    const time = clock();
    const stream = createLineStreamRedactor(createRedactor("secrets"), { timeBound: time.timeBound });
    expect(stream.push("Authorization: Bearer")).toEqual([]);
    time.advance(500);
    expect(stream.expire()).toEqual(["Authorization: Bearer"]);
    // When blank lines separate the introducer from its token, they are skipped.
    expect(stream.push("   ")).toEqual([]);
    expect(stream.push("")).toEqual([]);
    // Then the first token run is masked and the rest of that line is kept.
    expect(stream.push("   eyJhbGciOi.abc-123 rest")).toEqual(["[redacted] rest"]);
    expect(stream.push("public")).toEqual(["public"]);
  });

  test("holds a colored value over a doubled quote that would close it as written", () => {
    // Given
    const lines = ["\u001b[1mdb_password: 'first", "it''s hunter2", "end'", "service: web\u001b[0m"];
    // When / Then
    const redactor = createRedactor("secrets");
    const output = redactLineSequence({ redactor, payloadValues: () => [] }, lines);
    expect(output.filter((line) => line !== undefined)).toEqual([
      "\u001b[1mdb_password: [redacted]",
      "service: web\u001b[0m",
    ]);
  });

  test("masks a token after a colored introducer was released", () => {
    // Given a color code right before the introducer.
    const time = clock();
    const stream = createLineStreamRedactor(createRedactor("secrets"), { timeBound: time.timeBound });
    expect(stream.push("\u001b[32mBearer\u001b[0m")).toEqual([]);
    time.advance(500);
    expect(stream.expire()).toEqual(["\u001b[32mBearer\u001b[0m"]);
    // When / Then
    expect(stream.push("eyJhbGciOi.abc-123 rest")).toEqual(["[redacted] rest"]);
  });

  test("a prose word after a released Bearer introducer ends suppression untouched", () => {
    // Given an introducer released fail-closed.
    const time = clock();
    const stream = createLineStreamRedactor(createRedactor("secrets"), { timeBound: time.timeBound });
    expect(stream.push("Authorization: Bearer")).toEqual([]);
    time.advance(500);
    expect(stream.expire()).toEqual(["Authorization: Bearer"]);
    // When the value turns out to be prose, the line flows as written.
    expect(stream.push("token expected in the Authorization header")).toEqual([
      "token expected in the Authorization header",
    ]);
    expect(stream.push("public")).toEqual(["public"]);
  });

  test("a released Bearer introducer that never gets a token ends suppression at the bound", () => {
    // Given a released introducer and only whitespace lines.
    const time = clock();
    const stream = createLineStreamRedactor(createRedactor("secrets"), {
      timeBound: time.timeBound,
      maxHeldLines: 2,
    });
    expect(stream.push("Authorization: Bearer")).toEqual([]);
    time.advance(500);
    expect(stream.expire()).toEqual(["Authorization: Bearer"]);
    expect(stream.push("")).toEqual([]);
    expect(stream.push("  ")).toEqual([]);
    // Then the bound ends suppression and the next line flows again, even though
    // it could have carried the token.
    expect(stream.push("   ")).toEqual(["   "]);
    expect(stream.push("   abc123")).toEqual(["   abc123"]);
  });

  test("a truncated line during a Bearer continuation keeps suppressing until the bound", () => {
    // Given a released introducer and a truncated line, which lost synchronization.
    const time = clock();
    const stream = createLineStreamRedactor(createRedactor("secrets"), {
      timeBound: time.timeBound,
      maxHeldLines: 2,
    });
    expect(stream.push("Authorization: Bearer")).toEqual([]);
    time.advance(500);
    expect(stream.expire()).toEqual(["Authorization: Bearer"]);
    expect(stream.push("eye", { truncated: true })).toEqual([]);
    // When the token arrives, it cannot be trusted, so it stays suppressed.
    expect(stream.push("   eyJhbGciOi.abc-123")).toEqual([]);
    // Then the bound ends suppression and later lines flow again.
    expect(stream.push("   more")).toEqual(["   more"]);
  });

  test("redactLineSequence carries a released Bearer introducer into the token line", () => {
    // Given an introducer released at the line bound with a blank line after it.
    const result = redactLineSequence(
      { redactor: createRedactor("secrets"), payloadValues: () => [] },
      ["Authorization: Bearer", "", "   eyJhbGciOi.abc-123 rest"],
      { maxHeldLines: 1 },
    );
    // Then the token line keeps its position and only the token is masked.
    expect(result).toEqual(["Authorization: Bearer", "", "[redacted] rest"]);
  });

  test("build output masks a Bearer token released by the line bound", () => {
    // Given raw process bytes whose introducer is released before its token.
    const output = createOutputLineRedactor(
      { redactor: createRedactor("secrets"), payloadValues: () => [] },
      { maxHeldLines: 1 },
    );
    const lines = [
      ...output.write(encoder.encode("Authorization: Bearer\n\n   eyJhbGciOi.abc-123 rest\n")),
      ...output.end(),
    ];
    // Then the released introducer and blank line keep their positions.
    expect(lines).toEqual(["Authorization: Bearer", "", "[redacted] rest"]);
  });
});

describe("line continuation: a quote right after another secret's name", () => {
  const released = (first: string) => {
    const time = clock();
    const stream = createLineStreamRedactor(createRedactor("secrets"), { timeBound: time.timeBound });
    expect(stream.push(first)).toEqual([]);
    time.advance(500);
    return { stream, expired: stream.expire() };
  };

  test("opens that secret's value when text follows it, so both values stay hidden", () => {
    // Given a value whose closer never came, released at the time bound.
    const { stream, expired } = released("password: 'abc");
    expect(expired).toEqual(["password: '[redacted]'"]);
    // When the next quote belongs to another assignment, that value is masked too.
    expect(stream.push("API_TOKEN='hunter2' ok")).toEqual(["API_TOKEN=[redacted] ok"]);
    expect(stream.push("public")).toEqual(["public"]);
  });

  test("closes the value when nothing follows it, so later output still prints", () => {
    // Given a value whose own last line ends like an assignment.
    const { stream, expired } = released('DB_PASSWORD="line1');
    expect(expired).toEqual(["DB_PASSWORD=[redacted]"]);
    expect(stream.push('MySecret="')).toEqual([]);
    expect(stream.push("public")).toEqual(["public"]);
  });
});

describe("line continuation: a cut piece that opens a value", () => {
  test("holds a value whose name a mask before it would hide from a second look", () => {
    // Given a cut piece whose first mask ends in a quote that pairs with the second value's opener.
    const stream = createLineStreamRedactor(createRedactor("secrets"));
    expect(stream.releaseFragment(`?sig=x1'x1/secret='hunter2`)).toBe("?sig=[redacted]'x1/secret=[redacted]");
    // Then the pieces that follow are still inside that value.
    expect(stream.releaseFragment("tail' next")).toBe(" next");
  });

  test("a real line boundary consumes the trailing backslash, so the next quote closes", () => {
    // Given a released value whose continuation ends a line with a backslash.
    const time = clock();
    const stream = createLineStreamRedactor(createRedactor("secrets"), { timeBound: time.timeBound });
    expect(stream.push('password="first')).toEqual([]);
    time.advance(500);
    expect(stream.expire()).toEqual(["password=[redacted]"]);
    expect(stream.push("tail\\")).toEqual([]);
    // When the next line starts with a quote: the backslash escaped the newline
    // itself, so this quote is the closer and the rest of the line resumes.
    expect(stream.push('" public')).toEqual([" public"]);
    expect(stream.push("later")).toEqual(["later"]);
  });

  test("a fragment boundary keeps the backslash parity across the cut", () => {
    // Given a released value and a cut piece that ends exactly with a backslash.
    const time = clock();
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets"),
      payloadValues: () => [],
      timeBound: time.timeBound,
      maxPieceBytes: 12,
    });
    channel.feed(encoder.encode('password="a\n'));
    time.advance(500);
    channel.expire();
    expect(drain(channel)).toEqual(["password=[redacted]\n"]);
    channel.feed(encoder.encode("xxxxxxxxxxx\\"));
    expect(drain(channel)).toEqual([]);
    // When the next piece starts with a quote, the contiguous backslash escapes
    // it: it is not the closer, so the value stays suppressed.
    channel.feed(encoder.encode('" public\n'));
    expect(drain(channel)).toEqual([]);
    // Then a later real closer ends the value and only its tail survives.
    channel.feed(encoder.encode('x" tail\n'));
    expect(drain(channel)).toEqual([" tail\n"]);
    channel.end();
  });

  test("a cut piece that itself opens a quoted value keeps the continuation suppressed", () => {
    // Given one line longer than the piece cap whose assignment opens a quote at
    // the cut, so the opener and its value are split across pieces.
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets"),
      payloadValues: () => [],
      maxPieceBytes: 16,
    });
    channel.feed(encoder.encode('password="abcdefghijklmnopqrstuvwxyz'));
    // When the rest of the line (closer, suffix and later lines) arrives.
    channel.feed(encoder.encode('" tail\npublic\n'));
    channel.end();
    // Then no value byte survives and only the post-closer remainder is kept.
    const output = drain(channel).join("");
    expect(output).toBe("password=[redacted] tail\npublic\n");
    for (const value of ["abcdef", "ghijklmnopqrst", "wxyz"]) expect(output).not.toContain(value);
  });

  test("a cut piece that itself opens a Bearer introducer masks the token that follows", () => {
    // Given a piece cut exactly after the introducer, with no value layer hold.
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets"),
      payloadValues: () => [],
      maxPieceBytes: 21,
    });
    channel.feed(encoder.encode("Authorization: Bearer eyJhbGciOi.abc-123 rest"));
    channel.feed(encoder.encode("\npublic\n"));
    channel.end();
    // Then the token is masked and the rest of its line is kept.
    const output = drain(channel).join("");
    expect(output).toBe("Authorization: Bearer[redacted] rest\npublic\n");
    expect(output).not.toContain("eyJhbGciOi");
  });
});

describe("line continuation: a released YAML value", () => {
  test("a doubled apostrophe does not end the value of a key that starts its line", () => {
    // Given a value whose hold expired before the line with the apostrophe arrived.
    const time = clock();
    const stream = createLineStreamRedactor(createRedactor("secrets"), { timeBound: time.timeBound });
    expect(stream.push("password: 'abc")).toEqual([]);
    time.advance(500);
    expect(stream.expire()).toEqual(["password: '[redacted]'"]);
    // Then the value goes on until its own closer.
    expect(stream.push("it''s hunter2")).toEqual([]);
    expect(stream.push("end'")).toEqual([]);
    expect(stream.push("service: web")).toEqual(["service: web"]);
  });
});
