import { describe, expect, test } from "bun:test";
import { createRedactor } from "@lando/sdk/secrets";
import { createLiveChannel } from "../src/live-channel.ts";

const encoder = new TextEncoder();

const drain = (channel: {
  readonly queue: readonly { readonly chunk: string }[];
  readonly shift: () => void;
}): string => {
  const chunks: string[] = [];
  while (channel.queue.length > 0) {
    const head = channel.queue[0];
    if (head !== undefined) chunks.push(head.chunk);
    channel.shift();
  }
  return chunks.join("");
};

/** Deterministic xorshift32 PRNG for reproducible streaming chunk splits. */
const createRng = (seed: number) => {
  let state = seed >>> 0;
  return (maxExclusive: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % maxExclusive;
  };
};

const feedChunked = (
  text: string,
  maxPieceBytes: number,
  chunkSizes: readonly number[],
  values: readonly string[] = [],
): string => {
  const redactor = createRedactor("secrets", { values });
  const channel = createLiveChannel({
    kind: "bytes",
    redactor,
    payloadValues: () => values,
    maxPieceBytes,
  });
  const bytes = encoder.encode(text);
  let output = "";
  let offset = 0;
  let step = 0;
  while (offset < bytes.length) {
    const size = chunkSizes[step % chunkSizes.length] ?? bytes.length;
    step += 1;
    const end = Math.min(bytes.length, offset + Math.max(1, size));
    channel.feed(bytes.subarray(offset, end));
    output += drain(channel);
    offset = end;
  }
  channel.end();
  output += drain(channel);
  return output;
};

describe("live byte channel streaming differential fuzz", () => {
  const redactor = createRedactor("secrets");

  const CAP_SWEEP_CASES: readonly {
    readonly label: string;
    readonly suffix: string;
    readonly canary: string;
  }[] = [
    {
      label: "unquoted assignment",
      suffix: " DB_PASSWORD=CANARY_SECRET_1 done\n",
      canary: "CANARY_SECRET_1",
    },
    {
      label: "spaced assignment",
      suffix: " DB_PASSWORD = CANARY_SECRET_2 done\n",
      canary: "CANARY_SECRET_2",
    },
    {
      label: "double-quoted assignment",
      suffix: ' DB_PASSWORD="CANARY_SECRET_3" done\n',
      canary: "CANARY_SECRET_3",
    },
    {
      label: "single-quoted assignment",
      suffix: " DB_PASSWORD='CANARY_SECRET_4' done\n",
      canary: "CANARY_SECRET_4",
    },
    { label: "JSON quoted member", suffix: ',"password":"CANARY_SECRET_5"}\n', canary: "CANARY_SECRET_5" },
    {
      label: "JSON unquoted numeric member",
      suffix: ',"password": 987654321098765}\n',
      canary: "987654321098765",
    },
    { label: "colon-quoted form", suffix: ' password: "CANARY_SECRET_6" done\n', canary: "CANARY_SECRET_6" },
    { label: "Bearer token", suffix: " Bearer eyJhbGci.CANARY_SECRET_7 done\n", canary: "CANARY_SECRET_7" },
    {
      label: "Bearer prose-like prefix",
      suffix: " Bearer abcdefghCANARY_SECRET_8 done\n",
      canary: "CANARY_SECRET_8",
    },
    {
      label: "raw URL userinfo",
      suffix: " https://deploy:CANARY_SECRET_9@host/a.tgz\n",
      canary: "CANARY_SECRET_9",
    },
    {
      label: "raw URL embedded @",
      suffix: " https://deploy:p@ssCANARY_SECRET_10@host/a.tgz\n",
      canary: "CANARY_SECRET_10",
    },
    {
      label: "raw URL embedded quote",
      suffix: " https://deploy:hun'CANARY_SECRET_11@host/a.tgz\n",
      canary: "CANARY_SECRET_11",
    },
    {
      label: "password-only raw URL",
      suffix: " redis://:CANARY_SECRET_12@host/0\n",
      canary: "CANARY_SECRET_12",
    },
    {
      label: "percent-encoded URL userinfo",
      suffix: " https%3A%2F%2Fdeploy%3ACANARY_SECRET_13%40host%2Fa.tgz\n",
      canary: "CANARY_SECRET_13",
    },
    {
      label: "password-only percent-encoded URL",
      suffix: " redis%3A%2F%2F%3ACANARY_SECRET_14%40host%2F0\n",
      canary: "CANARY_SECRET_14",
    },
    {
      label: "signed query parameter",
      suffix: " https://host/p?sig=CANARY_SECRET_15&ok=1\n",
      canary: "CANARY_SECRET_15",
    },
  ];

  test.each(CAP_SWEEP_CASES)(
    "exhaustive byte-offset piece-cap sweep preserves equivalence for $label",
    ({ suffix, canary }) => {
      const maxPieceBytes = 64;
      for (let prefixLen = 0; prefixLen <= maxPieceBytes + 4; prefixLen += 1) {
        const line = `${"x".repeat(prefixLen)}${suffix}`;
        const expected = redactor.redactString(line);
        const streamed = feedChunked(line, maxPieceBytes, [line.length]);
        expect(streamed, `prefixLen=${prefixLen}`).not.toContain(canary);
        expect(streamed, `prefixLen=${prefixLen}`).toBe(expected);
      }
    },
  );

  test.each([
    {
      label: "overlong raw URL",
      line: `https://deploy:${"a".repeat(160)}CANARY_OVER_1@host/path\n`,
      canary: "CANARY_OVER_1",
      exactMatch: false,
    },
    {
      label: "overlong password-only raw URL",
      line: `redis://:${"a".repeat(160)}CANARY_OVER_2@host/0\n`,
      canary: "CANARY_OVER_2",
      exactMatch: false,
    },
    {
      label: "overlong raw URL with embedded @",
      line: `https://deploy:${"a".repeat(90)}@mid${"b".repeat(90)}CANARY_OVER_3@host/path\n`,
      canary: "CANARY_OVER_3",
      exactMatch: false,
    },
    {
      label: "overlong percent-encoded URL",
      line: `https%3A%2F%2Fdeploy%3A${"a".repeat(160)}CANARY_OVER_4%40host%2Fpath\n`,
      canary: "CANARY_OVER_4",
      exactMatch: false,
    },
    {
      label: "overlong password-only percent-encoded URL",
      line: `redis%3A%2F%2F%3A${"a".repeat(160)}CANARY_OVER_5%40host%2F0\n`,
      canary: "CANARY_OVER_5",
      exactMatch: false,
    },
    {
      label: "overlong Bearer token",
      line: `Bearer eyJhbGci.${"a".repeat(160)}CANARY_OVER_6 done\n`,
      canary: "CANARY_OVER_6",
      exactMatch: true,
    },
    {
      label: "overlong multiline Bearer token after introducer line",
      line: `Authorization: Bearer\n  eyJhbGci.${"a".repeat(160)}CANARY_OVER_6B done\n`,
      canary: "CANARY_OVER_6B",
      exactMatch: false,
    },
    {
      label: "overlong unquoted assignment",
      line: `DB_PASSWORD=${"a".repeat(160)}CANARY_OVER_7 done\n`,
      canary: "CANARY_OVER_7",
      exactMatch: true,
    },
    {
      label: "overlong spaced assignment",
      line: `DB_PASSWORD = ${"a".repeat(160)}CANARY_OVER_7B done\n`,
      canary: "CANARY_OVER_7B",
      exactMatch: true,
    },
    {
      label: "overlong unquoted JSON member",
      line: `{"password": ${"1".repeat(160)}9999988888}\n`,
      canary: "9999988888",
      exactMatch: true,
    },
  ])(
    "overlong $label exceeding maxPieceBytes never leaks across cap sizes",
    ({ line, canary, exactMatch }) => {
      const expected = redactor.redactString(line);
      for (const maxPieceBytes of [48, 64, 96, 128]) {
        const streamed = feedChunked(line, maxPieceBytes, [17, 7, 31, 5]);
        expect(streamed, `maxPieceBytes=${maxPieceBytes}`).not.toContain(canary);
        expect(streamed, `maxPieceBytes=${maxPieceBytes}`).toContain("[redacted]");
        if (exactMatch === true) {
          expect(streamed, `maxPieceBytes=${maxPieceBytes}`).toBe(expected);
        }
      }
    },
  );

  test("seeded random chunking across multi-secret and multiline inputs never leaks canaries", () => {
    const rng = createRng(0x5eed1234);
    const documents = [
      {
        text: [
          '{"cmd":"export TOKEN=","password":"CANARY_M1"}',
          "private_key: |",
          "  -----BEGIN KEY-----",
          "  CANARY_M2_BODY",
          "  -----END KEY-----",
          "host: ok",
          "Authorization: Bearer eyJ.CANARY_M3",
          "url=https://user:p@ssCANARY_M4@db.local/app?sig=CANARY_M5",
          "",
        ].join("\n"),
        canaries: ["CANARY_M1", "CANARY_M2_BODY", "CANARY_M3", "CANARY_M4", "CANARY_M5"],
      },
      {
        text: [
          `${"a".repeat(50)} DB_PASSWORD="multi\nCANARY_M6_LINE2"\npublic_after`,
          `${"b".repeat(55)} https%3A%2F%2Fuser%3ACANARY_M7%40host%2Fx`,
          `${"c".repeat(45)} redis://:CANARY_M8@cache/0`,
          "",
        ].join("\n"),
        canaries: ["CANARY_M6_LINE2", "CANARY_M7", "CANARY_M8"],
      },
    ];

    for (const { text, canaries } of documents) {
      for (const maxPieceBytes of [32, 48, 64]) {
        for (let trial = 0; trial < 20; trial += 1) {
          const sizes = Array.from({ length: 16 }, () => 1 + rng(23));
          const output = feedChunked(text, maxPieceBytes, sizes);
          for (const canary of canaries) {
            expect(output, `cap=${maxPieceBytes} trial=${trial}`).not.toContain(canary);
          }
          expect(output, `cap=${maxPieceBytes} trial=${trial}`).toContain("[redacted]");
        }
      }
    }
  });

  test("seeded payload-expiry + mid-line piece-cap combinations never leak post-expiry secrets", () => {
    const scenarios = [
      {
        label: "assignment across cap",
        values: ["SECRET_KEY_OTHER"],
        first: "API_SECRET_KEY",
        second: `=${"s".repeat(90)}CANARY_EXP_1 done\npublic-ok\n`,
        canary: "CANARY_EXP_1",
      },
      {
        label: "blanks across cap",
        values: ["SECRET_KEY_OTHER"],
        first: "API_SECRET_KEY",
        second: `${" ".repeat(90)}=CANARY_EXP_2 done\npublic-ok\n`,
        canary: "CANARY_EXP_2",
      },
      {
        label: "overlong name across cap",
        values: ["SECRET_KEY_OTHER"],
        first: "API_SECRET_KEY",
        second: `${"x".repeat(90)}=CANARY_EXP_3 done\npublic-ok\n`,
        canary: "CANARY_EXP_3",
      },
      {
        label: "raw URL across cap",
        values: ["sec_other"],
        first: "https://user:sec",
        second: `${"p".repeat(90)}CANARY_EXP_4@host/path\npublic-ok\n`,
        canary: "CANARY_EXP_4",
      },
      {
        label: "password-only URL across cap",
        values: ["sec_other"],
        first: "redis://:sec",
        second: `${"p".repeat(90)}CANARY_EXP_5@host/0\npublic-ok\n`,
        canary: "CANARY_EXP_5",
      },
      {
        label: "encoded URL across cap",
        values: ["sec_other"],
        first: "https%3A%2F%2Fuser%3Asec",
        second: `${"p".repeat(90)}CANARY_EXP_6%40host%2Fpath\npublic-ok\n`,
        canary: "CANARY_EXP_6",
      },
      {
        label: "password-only encoded URL across cap",
        values: ["sec_other"],
        first: "redis%3A%2F%2F%3Asec",
        second: `${"p".repeat(90)}CANARY_EXP_7%40host%2F0\npublic-ok\n`,
        canary: "CANARY_EXP_7",
      },
      {
        label: "quoted multiline after expired key",
        values: ["PASSWORD_OTHER"],
        first: "PASSWORD",
        second: `="${"q".repeat(90)}\nCANARY_EXP_8"\npublic-ok\n`,
        canary: "CANARY_EXP_8",
      },
    ];

    for (const { label, values, first, second, canary } of scenarios) {
      for (const maxPieceBytes of [32, 48, 64]) {
        for (const padLen of [0, 7, 19, maxPieceBytes - 4]) {
          let now = 1_000;
          const channel = createLiveChannel({
            kind: "bytes",
            redactor: createRedactor("secrets", { values }),
            payloadValues: () => values,
            timeBound: { maxHeldMillis: 500, now: () => now },
            maxPieceBytes,
          });
          const prefix = padLen > 0 ? `${"z".repeat(padLen)} ` : "";
          channel.feed(encoder.encode(`${prefix}${first}`));
          let output = drain(channel);
          now += 500;
          channel.expire();
          output += drain(channel);
          const tailBytes = encoder.encode(second);
          for (let offset = 0; offset < tailBytes.length; offset += 13) {
            channel.feed(tailBytes.subarray(offset, Math.min(tailBytes.length, offset + 13)));
            output += drain(channel);
          }
          channel.end();
          output += drain(channel);
          expect(output, `${label} cap=${maxPieceBytes} pad=${padLen}`).not.toContain(canary);
          expect(output, `${label} cap=${maxPieceBytes} pad=${padLen}`).toContain("[redacted]");
          expect(output, `${label} cap=${maxPieceBytes} pad=${padLen}`).toContain("public-ok\n");
        }
      }
    }
  });
});
