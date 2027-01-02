import { describe, expect, test } from "bun:test";
import { createRedactor } from "@lando/sdk/secrets";
import { createLiveChannel } from "../src/live-channel.ts";

const encoder = new TextEncoder();

const liveClock = (start = 1_000) => {
  let current = start;
  return {
    timeBound: { maxHeldMillis: 500, now: () => current },
    advance: (millis: number) => {
      current += millis;
    },
  };
};

describe("live channel payload hold", () => {
  test("clears the payload hold when a later write resolves the pending prefix", () => {
    // Given a registered multi-line value whose prefix the value layer withholds.
    const clock = liveClock();
    const values = ["left\nright"];
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });
    expect(channel.feed(encoder.encode("before left\n"))).toEqual(new Uint8Array(0));
    expect(channel.queue).toEqual([]);
    expect(channel.deadline()).toBe(1_500);
    // When the continuation completes the value inside the window.
    clock.advance(100);
    channel.feed(encoder.encode("right after\n"));
    // The value layer rewrote the bytes, so retained capture must fail closed.
    expect(channel.queue).toEqual([{ chunk: "before [redacted] after\n", changed: true }]);
    expect(channel.deadline()).toBeUndefined();
    channel.shift();
    // Then a new pending prefix starts its own window instead of inheriting the old start.
    clock.advance(500);
    channel.feed(encoder.encode("before left\n"));
    expect(channel.queue).toEqual([]);
    expect(channel.deadline()).toBe(2_100);
    channel.expire();
    expect(channel.queue).toEqual([]);
    // And it fails closed only at its own deadline.
    clock.advance(499);
    channel.expire();
    expect(channel.queue).toEqual([]);
    clock.advance(1);
    channel.expire();
    expect(channel.queue).toEqual([{ chunk: "before [redacted]\n", changed: true }]);
    expect(channel.deadline()).toBeUndefined();
  });
});

describe("live channel time bound", () => {
  test("a line released by a payload expiry fails closed at the payload deadline", () => {
    // Given a registered value whose newline the value layer withholds.
    const clock = liveClock();
    const values = ["left\nright"];
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });
    expect(channel.feed(encoder.encode('password="left\n'))).toEqual(new Uint8Array(0));
    expect(channel.queue).toEqual([]);
    expect(channel.deadline()).toBe(1_500);
    // When the payload hold expires, the still-open line keeps the original start.
    clock.advance(500);
    channel.expire();
    // Then it is masked at 500 ms, not after a second full window at 1000 ms.
    expect(channel.queue).toEqual([{ chunk: "password=[redacted]\n", changed: true }]);
    expect(channel.deadline()).toBeUndefined();
  });
});

describe("live channel retained bytes", () => {
  test("counts chunks queued but not yet delivered", () => {
    // Given a delivered chunk the sink has not committed or shifted.
    const values = ["hunter2"];
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
    });
    channel.feed(encoder.encode("hunter2\n"));
    expect(channel.queue).toHaveLength(1);
    // Then the budget sees the queued bytes, so a stalled client cannot grow memory
    // past the fail-closed limit.
    expect(channel.retainedBytes()).toBe(encoder.encode("[redacted]\n").length);
    channel.shift();
    expect(channel.retainedBytes()).toBe(0);
  });
});

describe("live channel payload hold start", () => {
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

  test("a record write that resolves the payload hold keeps its start for the line hold", () => {
    // Given a registered value whose newline the value layer withholds.
    const clock = liveClock();
    const values = ["left\nright"];
    const channel = createLiveChannel({
      kind: "record",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });
    channel.feed('password="left');
    expect(channel.deadline()).toBe(1_500);
    // When a later record resolves the value and its bytes open a quoted line.
    clock.advance(400);
    channel.feed("right");
    // Then the line hold keeps the payload hold's start instead of a second window.
    expect(channel.deadline()).toBe(1_500);
    clock.advance(100);
    channel.expire();
    expect(drain(channel)).toEqual(["password=[redacted]\n"]);
  });

  test("a byte write that resolves the payload hold keeps its start for the line hold", () => {
    // Given a registered value whose newline the value layer withholds.
    const clock = liveClock();
    const values = ["left\nright"];
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });
    channel.feed(encoder.encode('password="left\n'));
    expect(channel.deadline()).toBe(1_500);
    // When a later write resolves the value and its bytes open a quoted line.
    clock.advance(400);
    channel.feed(encoder.encode("right\n"));
    // Then the line hold keeps the payload hold's start instead of a second window.
    expect(channel.deadline()).toBe(1_500);
    clock.advance(100);
    channel.expire();
    expect(drain(channel)).toEqual(["password=[redacted]\n"]);
  });
});

describe("live channel continuation suppression", () => {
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

  test("a cut piece inside a released value stays suppressed until the closer arrives", () => {
    // Given a quoted value released fail-closed at the time bound.
    const clock = liveClock();
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets"),
      payloadValues: () => [],
      timeBound: clock.timeBound,
      maxPieceBytes: 32,
    });
    channel.feed(encoder.encode('password="a\n'));
    clock.advance(500);
    channel.expire();
    expect(drain(channel)).toEqual(["password=[redacted]\n"]);
    // When a piece cut at the piece cap continues the value, it is dropped.
    channel.feed(encoder.encode("b".repeat(40)));
    expect(drain(channel)).toEqual([]);
    // Then the line carrying the closer contributes nothing, and later lines flow.
    channel.feed(encoder.encode('tail"\n'));
    expect(drain(channel)).toEqual([]);
    channel.feed(encoder.encode("public\n"));
    expect(drain(channel)).toEqual(["public\n"]);
  });

  test.each([
    [String.raw`"x: 1\nmysql:\/\/drupal:hunter2@database\/db ready"`, ["@database", "ready"]],
    [
      String.raw`lorem ipsum dolor amet yy, {"data":"password: hunter2\nhost: db token=abcdef12"} end`,
      ["amet", "host", "end"],
    ],
    [String.raw`"x\tapi_key="b"'step 2 of 5\nBearer\n 5\"`, ["step"]],
  ])("text after a masked value is delivered once wherever the piece cap cuts %s", (line, words) => {
    for (let maxPieceBytes = 24; maxPieceBytes < 100; maxPieceBytes += 1) {
      const channel = createLiveChannel({
        kind: "bytes",
        redactor: createRedactor("secrets"),
        payloadValues: () => [],
        maxPieceBytes,
      });
      channel.feed(encoder.encode(`${line}\n`));
      channel.end();
      const delivered = drain(channel).join("");
      for (const word of words)
        expect(delivered.split(word), `cap ${maxPieceBytes}: ${delivered}`).toHaveLength(2);
    }
  });

  test("an unterminated tail after a released value is suppressed at end of stream", () => {
    // Given a released value whose continuation is still open.
    const clock = liveClock();
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets"),
      payloadValues: () => [],
      timeBound: clock.timeBound,
    });
    channel.feed(encoder.encode('password="a\n'));
    clock.advance(500);
    channel.expire();
    expect(drain(channel)).toEqual(["password=[redacted]\n"]);
    // When a partial line arrives and the stream ends.
    channel.feed(encoder.encode("still-inside"));
    channel.end();
    // Then nothing of the value's tail is delivered.
    expect(drain(channel)).toEqual([]);
  });

  test("a closer reached in a fragment resumes output at the remainder", () => {
    // Given a released value.
    const clock = liveClock();
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets"),
      payloadValues: () => [],
      timeBound: clock.timeBound,
      maxPieceBytes: 32,
    });
    channel.feed(encoder.encode('password="a\n'));
    clock.advance(500);
    channel.expire();
    expect(drain(channel)).toEqual(["password=[redacted]\n"]);
    // When the closer arrives inside a piece cut at the cap, with a suffix.
    channel.feed(encoder.encode(`b" tail-${"x".repeat(30)}`));
    // Then only the remainder after the whole value is delivered.
    const delivered = drain(channel);
    expect(delivered.join("")).toBe(` tail-${"x".repeat(24)}`);
    channel.end();
    delivered.push(...drain(channel));
    expect(delivered.join("")).toBe(` tail-${"x".repeat(30)}`);
  });
});

describe("live channel piece-cap boundary splits (#2995)", () => {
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

  test.each([
    { label: "assignment cut inside key", prefixLen: 65_528, suffix: " DB_PASSWORD=hunter2sekret done\n" },
    {
      label: "assignment cut between key and =",
      prefixLen: 65_524,
      suffix: " DB_PASSWORD=hunter2sekret done\n",
    },
    { label: "assignment cut right after =", prefixLen: 65_523, suffix: " DB_PASSWORD=hunter2sekret done\n" },
    {
      label: "assignment cut inside unquoted value",
      prefixLen: 65_519,
      suffix: " DB_PASSWORD=hunter2sekret done\n",
    },
    {
      label: "spaced assignment cut inside unquoted value",
      prefixLen: 65_517,
      suffix: " DB_PASSWORD = hunter2sekret done\n",
    },
    { label: "JSON member cut inside key", prefixLen: 65_529, suffix: ',"password":"hunter2sekret"}\n' },
    { label: "JSON member cut right after :", prefixLen: 65_524, suffix: ',"password":"hunter2sekret"}\n' },
    {
      label: "JSON member cut inside unquoted value",
      prefixLen: 65_519,
      suffix: ',"password": hunter2sekret}\n',
    },
    { label: "colon-quoted cut after colon", prefixLen: 65_525, suffix: ' password: "hunter2sekret" done\n' },
    { label: "flag cut before its value", prefixLen: 65_524, suffix: " --password hunter2sekret done\n" },
    { label: "flag cut inside its value", prefixLen: 65_518, suffix: " --password hunter2sekret done\n" },
    {
      label: "vendor token straddling the 64 KiB cap",
      prefixLen: 65_510,
      suffix: ` pushed ghp_${"aB1".repeat(10)}hunter2sekret done\n`,
    },
    { label: "Bearer cut inside introducer", prefixLen: 65_532, suffix: " Bearer hunter2sekret done\n" },
    {
      label: "Bearer cut after prose-like prefix",
      prefixLen: 65_522,
      suffix: " Bearer hunter2sekret done\n",
    },
    {
      label: "URL userinfo cut inside password",
      prefixLen: 65_516,
      suffix: " postgres://app:hunter2sekret@db:5432/app\n",
    },
    {
      label: "URL userinfo with embedded quote cut before @",
      prefixLen: 65_512,
      suffix: " https://deploy:hun'ter2sekret@host/a.tgz\n",
    },
    {
      label: "URL userinfo with embedded quote landing right on the 64 KiB cap",
      prefixLen: 65_516,
      suffix: " https://deploy:hun'ter2sekret@host/a.tgz\n",
    },
    {
      label: "JWT-sized (>512 B) URL password straddling the 64 KiB cap",
      prefixLen: 64_500,
      suffix: ` https://deploy:${"a".repeat(1_200)}hunter2sekret@host/a.tgz\n`,
    },
    {
      label: "JWT-sized (>512 B) percent-encoded URL password straddling the 64 KiB cap",
      prefixLen: 64_500,
      suffix: ` https%3A%2F%2Fdeploy%3A${"a".repeat(1_200)}hunter2sekret%40host%2Fa.tgz\n`,
    },
    {
      label: "JWT-sized (>512 B) Bearer token straddling the 64 KiB cap",
      prefixLen: 64_500,
      suffix: ` Bearer eyJhbGci.${"a".repeat(1_200)}hunter2sekret done\n`,
    },
    {
      label: "long (>512 B) unquoted assignment straddling the 64 KiB cap",
      prefixLen: 64_500,
      suffix: ` DB_PASSWORD=${"a".repeat(1_200)}hunter2sekret done\n`,
    },
    {
      label: "long (>512 B) unquoted JSON member straddling the 64 KiB cap",
      prefixLen: 64_500,
      suffix: `,"password": ${"1".repeat(1_200)}99999}\n`,
    },
    {
      label: "over-64-KiB Bearer token exceeding maxPieceBytes",
      prefixLen: 0,
      suffix: `Bearer eyJhbGci.${"a".repeat(70_000)}hunter2sekret done\n`,
    },
    {
      label: "over-64-KiB URL password exceeding maxPieceBytes",
      prefixLen: 0,
      suffix: `https://deploy:${"a".repeat(70_000)}hunter2sekret@host/a.tgz\n`,
    },
    {
      label: "over-64-KiB URL password with embedded @ exceeding maxPieceBytes",
      prefixLen: 0,
      suffix: `https://deploy:${"a".repeat(70_000)}@mid${"b".repeat(70_000)}hunter2sekret@host/a.tgz\n`,
    },
    {
      label: "over-64-KiB password-only URL exceeding maxPieceBytes",
      prefixLen: 0,
      suffix: `redis://:${"a".repeat(70_000)}hunter2sekret@host/0\n`,
    },
    {
      label: "over-64-KiB percent-encoded URL password exceeding maxPieceBytes",
      prefixLen: 0,
      suffix: `https%3A%2F%2Fdeploy%3A${"a".repeat(70_000)}hunter2sekret%40host%2Fa.tgz\n`,
    },
    {
      label: "over-64-KiB password-only percent-encoded URL exceeding maxPieceBytes",
      prefixLen: 0,
      suffix: `redis%3A%2F%2F%3A${"a".repeat(70_000)}hunter2sekret%40host%2F0\n`,
    },
    {
      label: "over-64-KiB percent-encoded URL with %40 straddling the 64 KiB cap",
      prefixLen: 0,
      suffix: `https%3A%2F%2Fdeploy%3A${"a".repeat(65_512)}h%40host%2Fa.tgz\n`,
    },
    {
      label: "over-64-KiB URL username before :password straddling the 64 KiB cap",
      prefixLen: 0,
      suffix: `https://${"u".repeat(65_528)}:hunter2sekret@host/a.tgz\n`,
    },
    {
      label: "over-64-KiB URL username with 4-digit prefix before rest of password",
      prefixLen: 0,
      suffix: `https://${"u".repeat(65_523)}:1234hunter2sekret@host/a.tgz\n`,
    },
  ])("masks $label across the 64 KiB cap", ({ prefixLen, suffix }) => {
    const redactor = createRedactor("secrets");
    const line = `${"x".repeat(prefixLen)}${suffix}`;
    const channel = createLiveChannel({
      kind: "bytes",
      redactor,
      payloadValues: () => [],
    });
    channel.feed(encoder.encode(line));
    const delivered = drain(channel);
    channel.end();
    delivered.push(...drain(channel));
    const output = delivered.join("");
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("ter2sekret");
    expect(output).not.toContain("sekret");
    expect(output).not.toContain("99999");
    expect(output).toContain("[redacted]");
    expect(output).toBe(redactor.redactString(line));
  });

  test("over-64-KiB unterminated URL password fails closed at end of stream", () => {
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets"),
      payloadValues: () => [],
    });
    channel.feed(encoder.encode(`https://deploy:${"p".repeat(70_000)}hunter2sekret`));
    const delivered = drain(channel);
    channel.end();
    delivered.push(...drain(channel));
    const output = delivered.join("");
    expect(output).toBe("https://[redacted]");
  });

  test("released Bearer continuation fails closed on prose-like fragment prefixes and emits [redacted] at EOF", () => {
    const clock = liveClock();
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets"),
      payloadValues: () => [],
      timeBound: clock.timeBound,
      maxPieceBytes: 32,
    });
    channel.feed(encoder.encode("Authorization: Bearer\n"));
    clock.advance(500);
    channel.expire();
    expect(drain(channel)).toEqual(["Authorization: Bearer\n"]);
    // First fragment after Bearer has spaces + short single-case letters (would look like prose if complete).
    channel.feed(encoder.encode(`${" ".repeat(26)}abcdef`));
    channel.feed(encoder.encode("1234567890 done\n"));
    const out1 = drain(channel).join("");
    expect(out1).not.toContain("abcdef");
    expect(out1).not.toContain("1234567890");
    expect(out1).toBe("[redacted] done\n");

    // Token split across a cap boundary that ends at EOF still emits [redacted].
    channel.feed(encoder.encode("Authorization: Bearer\n"));
    clock.advance(500);
    channel.expire();
    expect(drain(channel)).toEqual(["Authorization: Bearer\n"]);
    channel.feed(encoder.encode(`${" ".repeat(10)}${"a".repeat(40)}`));
    const beforeEnd = drain(channel).join("");
    channel.end();
    const atEnd = drain(channel).join("");
    expect(`${beforeEnd}${atEnd}`).toBe("[redacted]");
  });
});

describe("live channel payload hold expiry key context (#3011)", () => {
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

  const runScenario = (
    values: readonly string[],
    first: string,
    second: string,
    mode: "no-expiry" | "explicit-expire" | "write-after-deadline",
  ): string => {
    const clock = liveClock();
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });
    const chunks: string[] = [];
    channel.feed(encoder.encode(first));
    chunks.push(...drain(channel));
    if (mode !== "no-expiry") {
      expect(channel.deadline()).toBe(1_500);
      clock.advance(500);
      if (mode === "explicit-expire") {
        channel.expire();
        chunks.push(...drain(channel));
      }
    }
    channel.feed(encoder.encode(second));
    chunks.push(...drain(channel));
    channel.end();
    chunks.push(...drain(channel));
    return chunks.join("");
  };

  test.each([
    {
      label: "env assignment key prefix",
      values: ["SECRET_KEY_OTHER"],
      first: "API_SECRET_KEY",
      second: "=hunter2-canary\n",
    },
    {
      label: "JSON member key prefix",
      values: ["password_other"],
      first: '{"password',
      second: '":"hunter2-canary"}\n',
    },
    {
      label: "Bearer introducer prefix",
      values: ["Bearer_other"],
      first: "Authorization: Bearer",
      second: " eyJhbGci.hunter2-canary\n",
    },
    {
      label: "key plus separator prefix",
      values: ["password=other"],
      first: "before password=",
      second: "hunter2-canary done\n",
    },
    {
      label: "multiline quoted value after expired key",
      values: ["PASSWORD_OTHER"],
      first: "PASSWORD",
      second: '="hunter2-line1\nhunter2-canary"\npublic\n',
    },
    {
      label: "held newline followed by key prefix",
      values: ["left\nSECRET_KEY_OTHER"],
      first: "before left\nSECRET_KEY",
      second: "=hunter2-canary\n",
    },
  ])("fails closed on expiry for $label", ({ values, first, second }) => {
    const baseline = runScenario(values, first, second, "no-expiry");
    expect(baseline).not.toContain("hunter2-canary");
    for (const mode of ["explicit-expire", "write-after-deadline"] as const) {
      const expired = runScenario(values, first, second, mode);
      expect(expired, `${mode}`).not.toContain("hunter2-canary");
      expect(expired, `${mode}`).toContain("[redacted]");
    }
  });

  test("payload expiry never bypasses an active quoted continuation suppression", () => {
    const clock = liveClock();
    const values = ["SECRET_KEY_OTHER"];
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });
    const out: string[] = [];
    // Open a multiline quoted value and let it expire into suppression.
    channel.feed(encoder.encode('password="line1\n'));
    clock.advance(500);
    channel.expire();
    out.push(...drain(channel));
    expect(out).toEqual(["password=[redacted]\n"]);
    // Inside the suppressed quoted value, trigger a payload hold expiry.
    channel.feed(encoder.encode("CANARY_INSIDE_QUOTE API_SECRET_KEY"));
    clock.advance(500);
    channel.expire();
    out.push(...drain(channel));
    channel.feed(encoder.encode("=other-canary\n"));
    out.push(...drain(channel));
    channel.feed(encoder.encode('closing"\npublic\n'));
    out.push(...drain(channel));
    channel.end();
    out.push(...drain(channel));
    const combined = out.join("");
    expect(combined).not.toContain("CANARY_INSIDE_QUOTE");
    expect(combined).not.toContain("other-canary");
    expect(combined).toContain("public\n");
  });

  test("closing a suppressed quote on a line with an expired key and new open construct never leaks", () => {
    const clock = liveClock();
    const values = ["PASS_OTHER"];
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });
    const out: string[] = [];
    channel.feed(encoder.encode('password="line1\n'));
    clock.advance(500);
    channel.expire();
    out.push(...drain(channel));
    expect(out).toEqual(["password=[redacted]\n"]);
    // Line closes the earlier quote, expires mid-key, then opens a new Bearer introducer.
    channel.feed(encoder.encode('done" DB_PASS'));
    clock.advance(500);
    channel.expire();
    out.push(...drain(channel));
    channel.feed(encoder.encode("WORD=CANARY_HOLD_LEAK Bearer\n"));
    out.push(...drain(channel));
    channel.feed(encoder.encode("  eyJhbGci.CANARY_BEARER_NEXT\npublic\n"));
    out.push(...drain(channel));
    channel.end();
    out.push(...drain(channel));
    const combined = out.join("");
    expect(combined).not.toContain("CANARY_HOLD_LEAK");
    expect(combined).not.toContain("CANARY_BEARER_NEXT");
    expect(combined).toContain("public\n");
  });

  test("shadow open construct overrides wrong suppression armed by flushing a rewritten post-closer hold", () => {
    const clock = liveClock();
    const values = ["PASS_OTHER"];
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });
    const out: string[] = [];
    channel.feed(encoder.encode('password="line1\n'));
    clock.advance(500);
    channel.expire();
    out.push(...drain(channel));
    expect(out).toEqual(["password=[redacted]\n"]);
    // Closing quote is followed by an expired key opening a quoted multiline
    // secret whose first line ends with `Bearer` (the rewritten remainder only
    // sees `Bearer`, while the shadow sees the open `DB_PASSWORD="` quote).
    channel.feed(encoder.encode('done" DB_PASS'));
    clock.advance(500);
    channel.expire();
    out.push(...drain(channel));
    channel.feed(encoder.encode('WORD="secret Bearer\n'));
    out.push(...drain(channel));
    // Next line is plain lowercase prose (which would end a wrong Bearer
    // suppression) plus the closing quote of the real DB_PASSWORD secret.
    channel.feed(encoder.encode('canaryprose"\npublic\n'));
    out.push(...drain(channel));
    channel.end();
    out.push(...drain(channel));
    const combined = out.join("");
    expect(combined).not.toContain("canaryprose");
    expect(combined).toContain("public\n");
  });

  test("closing a suppressed quote before an expired key that opens a new quoted secret masks it", () => {
    const clock = liveClock();
    const values = ["PASS_OTHER"];
    const channel = createLiveChannel({
      kind: "bytes",
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });
    const out: string[] = [];
    channel.feed(encoder.encode('password="line1\n'));
    clock.advance(500);
    channel.expire();
    out.push(...drain(channel));
    expect(out).toEqual(["password=[redacted]\n"]);
    channel.feed(encoder.encode('done" DB_PASS'));
    clock.advance(500);
    channel.expire();
    out.push(...drain(channel));
    channel.feed(encoder.encode('WORD="secret-first\ncanary-second"\npublic\n'));
    out.push(...drain(channel));
    channel.end();
    out.push(...drain(channel));
    const combined = out.join("");
    expect(combined).not.toContain("secret-first");
    expect(combined).not.toContain("canary-second");
    expect(combined).toContain("public\n");
  });

  test.each([
    {
      label: "unquoted assignment split across a 64 KiB cap cut",
      values: ["SECRET_KEY_OTHER"],
      first: "API_SECRET_KEY",
      second: `=${"s".repeat(65_530)}hunter2-canary done\nnext-public\n`,
    },
    {
      label: "unquoted assignment spanning two 64 KiB cap cuts",
      values: ["SECRET_KEY_OTHER"],
      first: "API_SECRET_KEY",
      second: `=${"s".repeat(140_000)}hunter2-canary done\nnext-public\n`,
    },
    {
      label: "blanks spanning a 64 KiB cap cut between expired key and =",
      values: ["SECRET_KEY_OTHER"],
      first: "API_SECRET_KEY",
      second: `${" ".repeat(65_530)}=hunter2-canary done\nnext-public\n`,
    },
    {
      label: "overlong name run spanning a 64 KiB cap cut after expired key",
      values: ["SECRET_KEY_OTHER"],
      first: "API_SECRET_KEY",
      second: `${"x".repeat(65_530)}=hunter2-canary done\nnext-public\n`,
    },
    {
      label: "URL password spanning a 64 KiB cap cut after expired prefix",
      values: ["sec_other"],
      first: "https://user:sec",
      second: `${"p".repeat(65_530)}hunter2-canary@host/path\nnext-public\n`,
    },
    {
      label: "password-only URL spanning a 64 KiB cap cut after expired prefix",
      values: ["sec_other"],
      first: "redis://:sec",
      second: `${"p".repeat(65_530)}hunter2-canary@host/0\nnext-public\n`,
    },
    {
      label: "percent-encoded URL password spanning a 64 KiB cap cut after expired prefix",
      values: ["sec_other"],
      first: "https%3A%2F%2Fuser%3Asec",
      second: `${"p".repeat(65_530)}hunter2-canary%40host%2Fpath\nnext-public\n`,
    },
    {
      label: "password-only percent-encoded URL spanning a 64 KiB cap cut after expired prefix",
      values: ["sec_other"],
      first: "redis%3A%2F%2F%3Asec",
      second: `${"p".repeat(65_530)}hunter2-canary%40host%2F0\nnext-public\n`,
    },
    {
      label: "[redacted] sentinel straddling a 64 KiB cap cut on expire",
      values: ["SECRET_KEY_OTHER"],
      first: `${"x".repeat(65_526)}API_SECRET_KEY`,
      second: "=hunter2-canary done\nnext-public\n",
    },
  ])("keeps expiry shadow active across mid-line cap cuts for $label", ({ values, first, second }) => {
    for (const mode of ["explicit-expire", "write-after-deadline"] as const) {
      const output = runScenario(values, first, second, mode);
      expect(output, `${mode}`).not.toContain("hunter2-canary");
      expect(output, `${mode}`).not.toContain("pppppppp");
      expect(output, `${mode}`).toContain("[redacted]");
      expect(output, `${mode}`).toContain("next-public\n");
    }
  });
});

describe("raw live channel time bound", () => {
  const rawChannel = (values: ReadonlyArray<string>, clock = liveClock()) =>
    createLiveChannel({
      kind: "bytes",
      raw: true,
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
      timeBound: clock.timeBound,
    });

  test("expires a short held prompt tail as written at the deadline", () => {
    const clock = liveClock();
    const channel = rawChannel(["dH-secret-value"], clock);
    expect(new TextDecoder().decode(channel.feed(encoder.encode("started")))).toBe("starte");
    channel.commitReturned();
    expect(channel.deadline()).toBe(1_500);
    clock.advance(499);
    expect(channel.expire()).toEqual(new Uint8Array(0));
    clock.advance(1);
    expect(new TextDecoder().decode(channel.expire())).toBe("d");
    channel.commitReturned();
    expect(channel.deadline()).toBeUndefined();
    // A completion after the raw release is masked from the completion on.
    expect(new TextDecoder().decode(channel.feed(encoder.encode("H-secret-value\n")))).toBe("[redacted]\n");
  });

  test("expires a longer held prefix masked, and a short value split near its end masked", () => {
    const clock = liveClock();
    const long = rawChannel(["split-secret"], clock);
    long.feed(encoder.encode("value: split-"));
    long.commitReturned();
    clock.advance(500);
    expect(new TextDecoder().decode(long.expire())).toBe("[redacted]");

    const shortClock = liveClock();
    const short = rawChannel(["abcdef"], shortClock);
    short.feed(encoder.encode("abcd"));
    short.commitReturned();
    shortClock.advance(500);
    expect(new TextDecoder().decode(short.expire())).toBe("[redacted]");
  });

  test("keeps binary bytes and a split UTF-8 sequence byte exact across expiry", () => {
    const clock = liveClock();
    const channel = rawChannel(["\u00e9-secret-value"], clock);
    // Invalid bytes flow through; the first byte of the value's UTF-8
    // spelling is held as a possible prefix.
    expect(channel.feed(new Uint8Array([0xff, 0x00, 0xc3]))).toEqual(new Uint8Array([0xff, 0x00]));
    channel.commitReturned();
    clock.advance(500);
    expect(channel.expire()).toEqual(new Uint8Array([0xc3]));
    channel.commitReturned();
    // The rest of the value completes after the release and stays masked.
    expect(
      new TextDecoder().decode(channel.feed(new Uint8Array([0xa9, ...encoder.encode("-secret-value\n")]))),
    ).toBe("[redacted]\n");
  });

  test("re-presents an expired tail whose write was refused, exactly once", () => {
    const clock = liveClock();
    const channel = rawChannel(["dH-secret-value"], clock);
    expect(new TextDecoder().decode(channel.feed(encoder.encode("started")))).toBe("starte");
    channel.commitReturned();
    clock.advance(500);
    // The expiry commits the hold and returns the tail; the terminal
    // refuses the write, so the caller does not commit it.
    expect(new TextDecoder().decode(channel.expire())).toBe("d");
    // The tail is retained with a retry deadline instead of expiring
    // empty on the next tick and vanishing for the quiet wait.
    expect(channel.deadline()).toBe(2_000);
    expect(channel.retainedBytes()).toBe(2);
    clock.advance(500);
    expect(new TextDecoder().decode(channel.expire())).toBe("d");
    channel.commitReturned();
    expect(channel.expire()).toEqual(new Uint8Array(0));
    expect(channel.deadline()).toBeUndefined();
    // A completion after the retried release is still masked, and the
    // tail does not print a second time ahead of it.
    expect(new TextDecoder().decode(channel.feed(encoder.encode("H-secret-value\n")))).toBe("[redacted]\n");
    channel.commitReturned();

    // New output before the retry carries the retained tail ahead of it,
    // in order, rather than overtaking it.
    const overtaken = rawChannel(["dH-secret-value"], clock);
    overtaken.feed(encoder.encode("started"));
    overtaken.commitReturned();
    clock.advance(500);
    expect(new TextDecoder().decode(overtaken.expire())).toBe("d");
    expect(new TextDecoder().decode(overtaken.feed(encoder.encode("H-secret-value\n")))).toBe(
      "d[redacted]\n",
    );
    overtaken.commitReturned();
    expect(overtaken.expire()).toEqual(new Uint8Array(0));
  });

  test("without a time bound nothing expires", () => {
    const values = ["dH-secret-value"];
    const channel = createLiveChannel({
      kind: "bytes",
      raw: true,
      redactor: createRedactor("secrets", { values }),
      payloadValues: () => values,
    });
    channel.feed(encoder.encode("started"));
    channel.commitReturned();
    expect(channel.deadline()).toBeUndefined();
    expect(channel.expire()).toEqual(new Uint8Array(0));
    expect(new TextDecoder().decode(channel.end())).toBe("d");
  });
});
