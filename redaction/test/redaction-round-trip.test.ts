import { createOutputLineRedactor, redactLineSequence } from "@lando/redaction/line-stream";
import { createLiveChannel } from "@lando/redaction/live-channel";
import { REDACTED, type Redactor, createRedactor } from "@lando/sdk/secrets";
import {
  FAMILIES,
  type GeneratedDocument,
  SEEDS,
  buildDocument,
  makeRandom,
  randomInt,
} from "./support/redaction-documents.ts";

const encoder = new TextEncoder();
const MAX_BOUNDED_BYTES = 1 << 20;

const createDocumentRedactor = (doc: GeneratedDocument): Redactor =>
  createRedactor("secrets", {
    values: doc.substringValues,
    wholeTokenValues: doc.wholeTokenValues,
  });

const payloadValues = (doc: GeneratedDocument) => () => ({
  substring: doc.substringValues,
  wholeToken: doc.wholeTokenValues,
});

const assertNoSecret = (output: string, doc: GeneratedDocument, path: string): void => {
  expect(output, `${doc.family}#${doc.seed} (${doc.lineEnding}) emitted no mask on ${path}`).toContain(
    REDACTED,
  );
  for (const secret of doc.secrets) {
    expect(
      output.includes(secret),
      `${doc.family}#${doc.seed} (${doc.lineEnding}) leaked ${secret} on ${path}`,
    ).toBe(false);
  }
};

const drain = (
  channel: {
    readonly queue: readonly { readonly chunk: string }[];
    readonly shift: () => void;
    readonly expire: () => void;
  },
  chunks: string[],
): void => {
  while (channel.queue.length > 0) {
    const head = channel.queue[0];
    if (head !== undefined) chunks.push(head.chunk);
    channel.shift();
  }
  channel.expire();
  while (channel.queue.length > 0) {
    const head = channel.queue[0];
    if (head !== undefined) chunks.push(head.chunk);
    channel.shift();
  }
};

const encodedValue = (prefix: string, value: string, terminator = "\n"): string =>
  JSON.stringify({ content: `${prefix}DB_PASSWORD: "${value}"${terminator}next: ok` });

const quotedCases = [
  ["YAML scalar", "password: 'abc''hunter2'", "password: '[redacted]'"],
  ["shell word", "password='abc''hunter2'", "password=[redacted]"],
  ["quoted-key member", "{'password': 'abc''hunter2'}", "{'password': '[redacted]'}"],
  [
    "encoded value after newline",
    encodedValue("x: 1\n", String.raw`ab\"hunter2`),
    encodedValue("x: 1\n", REDACTED),
  ],
  ["encoded value at start", encodedValue("", String.raw`ab\"hunter2`), encodedValue("", REDACTED)],
  [
    "encoded value ending in a backslash before another secret",
    encodedValue("", String.raw`ab\\`, '\nAPI_TOKEN: "hunter2"\n'),
    encodedValue("", REDACTED, `\nAPI_TOKEN: "${REDACTED}"\n`),
  ],
  [
    "twice-encoded value holding a quote and a trailing backslash",
    JSON.stringify({ log: encodedValue("", String.raw`ab\"hunter2\\`) }),
    JSON.stringify({ log: encodedValue("", REDACTED) }),
  ],
] as const;

/** `''` here is the value's closer beside the closer of the message around it. */
const quotedMessageCases = [
  [
    "value ending a quoted message",
    "Invalid option 'password='hunter2''",
    `Invalid option 'password=${REDACTED}'`,
  ],
  [
    "value ending a quoted message before more text",
    "'x password: 'hunter2'' isn't set",
    `'x password: '${REDACTED}'' isn't set`,
  ],
  [
    "value after another quoted field",
    "'host='db' password='hunter2'' failed",
    `'host='db' password=${REDACTED}' failed`,
  ],
  ["value in a message with a suffix", "b'password='hunter2''s", `b'password=${REDACTED}'s`],
  [
    "value before another quoted value",
    "password: 'x'' token: 'hunter2'",
    `password: '${REDACTED}'' token: '${REDACTED}'`,
  ],
  [
    "value ending a quoted message inside JSON",
    JSON.stringify({ c: "a: 1\n'password='hunter2''.", user: "bob" }),
    JSON.stringify({ c: `a: 1\n'password=${REDACTED}'.`, user: "bob" }),
  ],
  ["doubled quote inside a quoted message", "'password='abc''hunter2' b'", `'password=${REDACTED} b'`],
  [
    "value ending a quoted message before a quoted path",
    "'password='hunter2'' not found in '/etc/app.conf'",
    `'password=${REDACTED}' not found in '/etc/app.conf'`,
  ],
  ["masked value before a doubled quote", `password: '${REDACTED}''x' y`, `password: '${REDACTED}''x' y`],
] as const;

const encodedLineCases = [
  [
    "encoded value holding an apostrophe before another line",
    JSON.stringify({ c: "API_TOKEN='it''s'\nnext line" }),
    JSON.stringify({ c: `API_TOKEN=${REDACTED} line` }),
  ],
  [
    "encoded value holding an apostrophe before another secret",
    JSON.stringify({ c: "API_TOKEN='it''s'\nDB_PASSWORD='hunter2'" }),
    JSON.stringify({ c: `API_TOKEN=${REDACTED}'s'\nDB_PASSWORD=${REDACTED}` }),
  ],
  [
    "encoded value holding a quote before another secret in single-quoted JSON",
    `curl -d '${JSON.stringify({ c: 'DB_PASSWORD="ab\\"cd"\nAPI_TOKEN="hunter2"' })}' https://h/x`,
    `curl -d '${String.raw`{"c":"DB_PASSWORD=${REDACTED}\"\nAPI_TOKEN=${REDACTED}"}`}' https://h/x`,
  ],
  [
    "encoded value holding a quote in a cut-off single-quoted line",
    String.raw`curl -d '{"c":"DB_PASSWORD=\"ab\\\"hunter2`,
    `curl -d '{"c":"DB_PASSWORD=${REDACTED}`,
  ],
  [
    "shell word with a literal backslash in a quoted string",
    String.raw`"API_TOKEN='abc'\tail\new" next`,
    `"API_TOKEN=${REDACTED}" next`,
  ],
  [
    "encoded value holding a quote in a cut-off line",
    String.raw`{"c":"password=\"ab\\\"hunter2`,
    `{"c":"password=${REDACTED}`,
  ],
] as const;

const referenceCases = [
  ["env", "$PASS", "\t", "x:\n  "],
  ["secret store", "${secret:X}", "\n", "x:\n  "],
  ["path expression", "{{ services.database.creds.password }}", "\r", "x:\n  "],
  ["key-first reference", "${secret:X}", "\n", ""],
] as const;

for (const [name, input, expected] of [
  ...quotedCases,
  ...quotedMessageCases,
  ...encodedLineCases,
  ...referenceCases.map(([name, value, terminator, prefix]) => {
    const input = encodedValue(prefix, value, terminator);
    return [name, input, input] as const;
  }),
]) {
  test(`redacts ${name} consistently in complete text and at every byte split`, () => {
    const scope = { redactor: createRedactor("secrets"), payloadValues: () => [] };
    expect(scope.redactor.redactString(input)).toBe(expected);
    expect(scope.redactor.redactString(expected)).toBe(expected);
    const bytes = encoder.encode(`${input}\n`);
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const stream = createOutputLineRedactor(scope);
      const live = createLiveChannel({ kind: "bytes", ...scope });
      const lines = [bytes.subarray(0, cut), bytes.subarray(cut)].flatMap((chunk) => {
        live.feed(chunk);
        return stream.write(chunk);
      });
      live.end();
      expect([...lines, ...stream.end()], `line stream at ${cut}`).toEqual([expected]);
      expect(live.queue.map(({ chunk }) => chunk).join(""), `live at ${cut}`).toBe(`${expected}\n`);
    }
  });
}

test.each(quotedCases.filter(([name]) => name.includes("encoded")))(
  "masks a capped %s without leaking its quoted tail",
  (_, input, expected) => {
    const scope = { redactor: createRedactor("secrets"), payloadValues: () => [] };
    const bytes = encoder.encode(`${input}\n`);
    const valueStart = input.indexOf("ab");
    for (let cap = valueStart; cap < input.length; cap += 1) {
      const live = createLiveChannel({ kind: "bytes", ...scope, maxPieceBytes: cap });
      live.feed(bytes);
      live.end();
      expect(live.queue.map(({ chunk }) => chunk).join(""), `cap at ${cap}`).toBe(`${expected}\n`);
    }
  },
);

const runDocument = (doc: GeneratedDocument): void => {
  const redactor = createDocumentRedactor(doc);
  const scope = { redactor, payloadValues: payloadValues(doc) };
  const random = makeRandom(doc.seed * 1_000 + doc.family.length);

  // Complete text: every secret masked, every public canary intact.
  const complete = redactor.redactString(doc.text);
  assertNoSecret(complete, doc, "redactString");
  for (const value of doc.publics) {
    expect(
      complete.includes(value),
      `${doc.family}#${doc.seed} (${doc.lineEnding}) lost public ${value}`,
    ).toBe(true);
  }

  // Idempotence.
  expect(redactor.redactString(complete), `${doc.family}#${doc.seed} is not idempotent`).toBe(complete);

  // Bounded output masks exactly what unbounded output masks.
  const bounded = redactor.redactStringBounded?.(doc.text, MAX_BOUNDED_BYTES);
  expect(bounded, `${doc.family}#${doc.seed} has no bounded redactor`).toBe(complete);

  // A line sequence keeps every released line in order.
  const sequence = redactLineSequence(scope, doc.text.split("\n"))
    .filter((line): line is string => line !== undefined)
    .join("\n");
  assertNoSecret(sequence, doc, "redactLineSequence");

  // Raw bytes in random chunk sizes, as a process pipe delivers them.
  const bytes = encoder.encode(doc.text);
  const output = createOutputLineRedactor(scope);
  const streamed: string[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const end = Math.min(offset + 1 + randomInt(random, 63), bytes.length);
    streamed.push(...output.write(bytes.subarray(offset, end)));
    offset = end;
  }
  streamed.push(...output.end());
  assertNoSecret(streamed.join("\n"), doc, "outputLineRedactor");

  // Live record channel with a caller-owned clock that both stays inside and
  // crosses the 500 ms hold.
  {
    let now = 1_000;
    const recordChannel = createLiveChannel({
      kind: "record",
      redactor,
      payloadValues: payloadValues(doc),
      timeBound: { maxHeldMillis: 500, now: () => now },
    });
    const records: string[] = [];
    for (const line of doc.text.split("\n")) {
      if (random() < 0.4) now += randomInt(random, 700);
      recordChannel.feed(line);
      drain(recordChannel, records);
    }
    recordChannel.end();
    drain(recordChannel, records);
    assertNoSecret(records.join(""), doc, "liveChannelRecord");
  }

  // Live byte channel with random chunking and clock advances.
  {
    let byteNow = 1_000;
    const byteChannel = createLiveChannel({
      kind: "bytes",
      redactor,
      payloadValues: payloadValues(doc),
      timeBound: { maxHeldMillis: 500, now: () => byteNow },
    });
    const pieces: string[] = [];
    let byteOffset = 0;
    while (byteOffset < bytes.length) {
      if (random() < 0.4) byteNow += randomInt(random, 700);
      const end = Math.min(byteOffset + 1 + randomInt(random, 63), bytes.length);
      byteChannel.feed(bytes.subarray(byteOffset, end));
      drain(byteChannel, pieces);
      byteOffset = end;
    }
    byteChannel.end();
    drain(byteChannel, pieces);
    assertNoSecret(pieces.join(""), doc, "liveChannelBytes");
  }
};

describe("redaction generative round trip", () => {
  for (const family of FAMILIES) {
    describe(family, () => {
      for (let seed = 0; seed < SEEDS; seed += 1) {
        for (const lineEnding of ["lf", "crlf"] as const) {
          test(`${family} seed ${seed} ${lineEnding}`, () => {
            runDocument(buildDocument(family, seed, lineEnding));
          });
        }
      }
    });
  }
});
