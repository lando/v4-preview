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
    JSON.stringify({ c: "API_TOKEN='it''s'\nhost: db" }),
    JSON.stringify({ c: `API_TOKEN=${REDACTED} db` }),
  ],
  [
    "encoded value holding an apostrophe before another secret",
    JSON.stringify({ c: "API_TOKEN='it''s'\nDB_PASSWORD='hunter2'" }),
    JSON.stringify({ c: `API_TOKEN=${REDACTED}` }),
  ],
  [
    "encoded value holding a quote before another secret in single-quoted JSON",
    `curl -d '${JSON.stringify({ c: 'DB_PASSWORD="ab\\"cd"\nAPI_TOKEN="hunter2"' })}' https://h/x`,
    `curl -d '{"c":"DB_PASSWORD=${REDACTED}"}' https://h/x`,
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

/** A JSON string literal is read as the text it encodes; bytes outside a masked value stay as written. */
const decodedLiteralCases = [
  [
    "assignment after an escape the raw text reads as a name",
    String.raw`{"path": "C:\token=hunter2"}`,
    String.raw`{"path": "C:\token=${REDACTED}"}`,
  ],
  [
    "Bearer after an escape the raw text reads as a word",
    String.raw`{"m": "x \bearer abc123def456"}`,
    String.raw`{"m": "x \bearer ${REDACTED}"}`,
  ],
  [
    "encoded text inside an unquoted value",
    String.raw`password={"c":"token=x\ny"}`,
    `password=${REDACTED}"c":"token=${REDACTED}"}`,
  ],
  [
    "URL userinfo with escaped slashes",
    String.raw`{"url":"mysql:\/\/drupal:hunter2@database\/db"}`,
    String.raw`{"url":"mysql:\/\/${REDACTED}@database\/db"}`,
  ],
  [
    "query separator spelled as a unicode escape",
    String.raw`{"url":"https://x/?a=1\u0026sig=hunter2\u0026page=2"}`,
    String.raw`{"url":"https://x/?a=1\u0026sig=${REDACTED}\u0026page=2"}`,
  ],
  [
    "block-mapping key after an encoded newline",
    String.raw`{"c":"x: 1\npassword: \"hunter2\"\ny: 2"}`,
    String.raw`{"c":"x: 1\npassword: \"${REDACTED}\"\ny: 2"}`,
  ],
  [
    "JSON inside JSON",
    String.raw`{"m":"{\"c\":\"x: 1\\npassword: \\\"hunter2\\\"\\ny: 2\"}"}`,
    String.raw`{"m":"{\"c\":\"x: 1\\npassword: \\\"${REDACTED}\\\"\\ny: 2\"}"}`,
  ],
  [
    "whole-name key after an encoded newline",
    String.raw`{"c":"a\nauth=hunter2"}`,
    String.raw`{"c":"a\nauth=${REDACTED}"}`,
  ],
  [
    "plain block-mapping value after an encoded newline",
    String.raw`{"c":"a: 1\npassword: hunter2 more\nservice: web"}`,
    String.raw`{"c":"a: 1\npassword: ${REDACTED}\nservice: web"}`,
  ],
  [
    "Bearer token after an encoded newline",
    String.raw`{"c":"Authorization:\nBearer abc123def456ghi789\nservice: web"}`,
    String.raw`{"c":"Authorization:\nBearer ${REDACTED}\nservice: web"}`,
  ],
  [
    "block scalar inside an encoded string",
    String.raw`{"c":"private_key: |\n  abc\n  def\nservice: web"}`,
    String.raw`{"c":"private_key: |\n  ${REDACTED}\nservice: web"}`,
  ],
  [
    "second value of an encoded env file",
    String.raw`{"c":"API_TOKEN='x'\nDB_PASSWORD='hunter2'"}`,
    `{"c":"API_TOKEN=${REDACTED}"}`,
  ],
  [
    "quoted key in a single-quoted message",
    `Invalid 'password: "hunter2"'`,
    `Invalid 'password: "${REDACTED}"'`,
  ],
  [
    "quoted key in a double-quoted message",
    `Invalid "password: 'hunter2'"`,
    `Invalid "password: '${REDACTED}'"`,
  ],
  [
    "whole-name key after an escape letter outside a JSON string",
    String.raw`'a\nauth=hunter2'`,
    String.raw`'a\nauth=${REDACTED}'`,
  ],
] as const;

/** A reference in encoded text stays readable wherever the same text shows it when printed on its own. */
const encodedReferenceCases = [
  ["assignment", "a\nauth=${secret:APP_KEY}\nb"],
  ["last assignment", "a\nauth=$APP_KEY"],
  ["double-quoted assignment", 'a\nauth="${secret:APP_KEY}"\nb'],
  ["quoted message", `Invalid 'password: "\${APP_KEY}"'\nb`],
].flatMap(([name, text]) => {
  const once = JSON.stringify({ c: text });
  const twice = JSON.stringify({ m: once });
  return [
    [`${name} reference inside JSON`, once, once] as const,
    [`${name} reference inside JSON inside JSON`, twice, twice] as const,
  ];
});

/** A shell word is every adjacent quoted part and suffix, up to the quote that closes the text around it. */
const shellWordCases = [
  ["escaped quote between single-quoted parts", String.raw`password='it'\''hunter2'`, `password=${REDACTED}`],
  ["double-quoted part after a single-quoted part", `password='abc'"hunter2"`, `password=${REDACTED}`],
  ["double-quoted part after a double-quoted part", `password="abc""hunter2"`, `password=${REDACTED}`],
  ["quoted part after a bare suffix", `password='abc'def"hunter2"`, `password=${REDACTED}`],
  ["unterminated double-quoted part", `password='abc'"hunter2`, `password=${REDACTED}`],
  ["cut-off part that holds another assignment", `password='x'"host=db`, `password=${REDACTED}"host=db`],
  [
    "apostrophe of the prose after a value",
    `password="x"'s value isn't set`,
    `password=${REDACTED}'s value isn't set`,
  ],
  ["closer of the message around a value", "'password='x'' is wrong", `'password=${REDACTED}' is wrong`],
  [
    "closer of the JSON string around a value",
    `{"cmd":"TOKEN='x'","user":"bob"}`,
    `{"cmd":"TOKEN=${REDACTED}","user":"bob"}`,
  ],
  [
    "closer of the JSON string after a stray apostrophe",
    `it' {"cmd":"TOKEN='x'","user":"bob"}`,
    `it' {"cmd":"TOKEN=${REDACTED}","user":"bob"}`,
  ],
  ["single-quoted member value before a stray quote", `{"password":'a'}"`, `{"password":'${REDACTED}'}"`],
  [
    "quoted key right after a value",
    `TOKEN='x'"password": "hunter2"`,
    `TOKEN=${REDACTED}"password": "${REDACTED}"`,
  ],
  [
    "value holding the closer of the string around it",
    `mysql -e "x password='"hunter2"'"`,
    `mysql -e "x password=${REDACTED}"`,
  ],
  ["value reaching past a JSON string", `{"a": "x password='a", b'}`, `{"a": "x password=${REDACTED}}`],
] as const;

/** A value that spans lines; the stream holds it until its closer. */
const multiLineCases = [
  [
    "value reaching past a string onto the next line",
    `say "x": "password='ab"\ncd'`,
    `say "x": "password=${REDACTED}`,
  ],
  [
    "value opened inside a string and closed two lines later",
    `echo "password='"\nhunter2\n'`,
    `echo "password=${REDACTED}`,
  ],
  ["apostrophe on a later line of a value", "password: 'abc\nit''s hunter2\nend'", `password: '${REDACTED}'`],
  ["apostrophe on the key's own line", "password: 'it''s abc\nhunter2'\nok", `password: '${REDACTED}'\nok`],
  [
    "doubled quote ending a line before another value",
    "password: 'x''\nfoo token: 'hunter2'",
    `password: '${REDACTED}''\nfoo token: '${REDACTED}'`,
  ],
  [
    "quoted key after a value that spans lines",
    `token: "a\nb" "/secret="hunter2`,
    `token: "${REDACTED}" "/secret=${REDACTED}`,
  ],
  [
    "assignment after a value holding an apostrophe",
    `password: 'it''s\nmine' "; export API_TOKEN="hunter2`,
    `password: '${REDACTED}' "; export API_TOKEN=${REDACTED}`,
  ],
  [
    "quoted key after a value that opens with a doubled quote",
    `token: '''\n'"/secret="hunter2`,
    `token: '${REDACTED}'"/secret=${REDACTED}`,
  ],
  [
    "closer that starts its own line",
    `password: "hunter2\n"\nnext line`,
    `password: "${REDACTED}"\nnext line`,
  ],
] as const;

/** Text between two strings is not the inside of one. */
const plainTextCases = (
  [
    ["path between two strings", String.raw`copied "a.txt" token: 12 files to C:\new\backup "ok"`],
    ["reference between two strings", String.raw`say "hi" password: $DB_PASSWORD in C:\repo\new "quoted"`],
  ] as const
).map(([name, text]) => [name, text, text] as const);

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
  ...decodedLiteralCases,
  ...encodedReferenceCases,
  ...shellWordCases,
  ...multiLineCases,
  ...plainTextCases,
  ...referenceCases.map(([name, value, terminator, prefix]) => {
    const input = encodedValue(prefix, value, terminator);
    return [name, input, input] as const;
  }),
]) {
  test(`redacts ${name} consistently in complete text and at every byte split`, () => {
    const scope = { redactor: createRedactor("secrets"), payloadValues: () => [] };
    expect(scope.redactor.redactString(input)).toBe(expected);
    expect(scope.redactor.redactString(expected)).toBe(expected);
    expect(scope.redactor.redactStringBounded?.(input, MAX_BOUNDED_BYTES)).toBe(expected);
    const bytes = encoder.encode(`${input}\n`);
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const stream = createOutputLineRedactor(scope);
      const live = createLiveChannel({ kind: "bytes", ...scope });
      const lines = [bytes.subarray(0, cut), bytes.subarray(cut)].flatMap((chunk) => {
        live.feed(chunk);
        return stream.write(chunk);
      });
      live.end();
      expect([...lines, ...stream.end()], `line stream at ${cut}`).toEqual(expected.split("\n"));
      expect(live.queue.map(({ chunk }) => chunk).join(""), `live at ${cut}`).toBe(`${expected}\n`);
    }
  });
}

/** Mis-paired quotes around a key: whatever each path prints, the value stays hidden. */
const hiddenValueCases = [
  ["value after a string that closes on its own opener", `{"c":" xpassword='"}hunter2`],
  ["value after a string that closes before its key", `{"c":"}password='"}hunter2'`],
  ["member opened inside an unquoted value", `TOKEN="c":""password":"{hunter2`],
  ["member opened after a quoted key in a message", `'password: "password":"hunter2`],
  ["second query value behind an escaped opener", String.raw`?sig=\"a"''?sig=\"hunter2`],
  ["key inside an unquoted query value", `?sig=hunter2password='a''"x`],
] as const;

test.each(hiddenValueCases)("keeps a %s hidden in complete text and at every byte split", (_, input) => {
  const scope = { redactor: createRedactor("secrets"), payloadValues: () => [] };
  const complete = scope.redactor.redactString(input);
  expect(complete).not.toContain("hunter2");
  expect(scope.redactor.redactString(complete)).toBe(complete);
  expect(scope.redactor.redactStringBounded?.(input, MAX_BOUNDED_BYTES)).toBe(complete);
  const bytes = encoder.encode(`${input}\n`);
  for (let cut = 1; cut < bytes.length; cut += 1) {
    const stream = createOutputLineRedactor(scope);
    const live = createLiveChannel({ kind: "bytes", ...scope });
    const lines = [bytes.subarray(0, cut), bytes.subarray(cut)].flatMap((chunk) => {
      live.feed(chunk);
      return stream.write(chunk);
    });
    live.end();
    expect([...lines, ...stream.end()].join("\n"), `line stream at ${cut}`).not.toContain("hunter2");
    expect(live.queue.map(({ chunk }) => chunk).join(""), `live at ${cut}`).not.toContain("hunter2");
  }
});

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
