import { describe, expect, test } from "bun:test";
import {
  continueSecretValue,
  createRedactor,
  findOpenSecretConstruct,
  maskOpenSecretConstruct,
  startSecretContinuation,
} from "@lando/sdk/secrets";

const redactor = createRedactor("secrets");
const BOUND = 1 << 20;

const expectCompleteBoundedAndIdempotent = (input: string, expected: string): void => {
  const actual = redactor.redactString(input);
  expect(actual).toBe(expected);
  expect(redactor.redactStringBounded?.(input, BOUND)).toBe(expected);
  expect(redactor.redactString(actual)).toBe(actual);
};

describe("URL userinfo raw `@` handling (#2992)", () => {
  test("masks userinfo up to the last `@` before the authority ends", () => {
    expectCompleteBoundedAndIdempotent(
      "postgres://app:p@ss-tail@db:5432/app",
      "postgres://[redacted]@db:5432/app",
    );
    expectCompleteBoundedAndIdempotent(
      "postgres://app:p@ss@more@db:5432/app",
      "postgres://[redacted]@db:5432/app",
    );
    expectCompleteBoundedAndIdempotent("redis://:p@ss-tail@cache:6379/0", "redis://[redacted]@cache:6379/0");
    expectCompleteBoundedAndIdempotent("a://u:p@h/ b://u:q@h/", "a://[redacted]@h/ b://[redacted]@h/");
    expectCompleteBoundedAndIdempotent(
      "postgres://app:p@ss@db?email=a@b#c@d",
      "postgres://[redacted]@db?email=a@b#c@d",
    );
  });

  test("stops at enclosing JSON or Python delimiters instead of crossing into an email", () => {
    expectCompleteBoundedAndIdempotent(
      '{"url":"postgres://app:p@db","email":"a@b.com"}',
      '{"url":"postgres://[redacted]@db","email":"a@b.com"}',
    );
    expectCompleteBoundedAndIdempotent(
      '{"url":"https://example.com","email":"a@b.com"}',
      '{"url":"https://example.com","email":"a@b.com"}',
    );
    expectCompleteBoundedAndIdempotent(
      "{'url':'postgres://app:p@db','email':'a@b.com'}",
      "{'url':'postgres://[redacted]@db','email':'a@b.com'}",
    );
    expectCompleteBoundedAndIdempotent(
      "https://deploy:s3cr'et@host/recipe.tgz",
      "https://[redacted]@host/recipe.tgz",
    );
  });

  test("masks percent-encoded URL userinfo containing `%40` in the password", () => {
    expectCompleteBoundedAndIdempotent(
      "postgres%3A%2F%2Fapp%3Ap%40ss-tail%40db%3A5432%2Fapp",
      "postgres%3A%2F%2F[redacted]%40db%3A5432%2Fapp",
    );
  });
});

describe("empty assignment and query inside enclosing strings (#2994)", () => {
  test("never consumes the closing quote of a JSON, Python, or escaped-JSON string", () => {
    const cases: readonly [string, string][] = [
      ['{"cmd":"export TOKEN=","password":"hunter2"}', '{"cmd":"export TOKEN=","password":"[redacted]"}'],
      [
        '{"url":"https://cdn.example.test/a?sig=","api_key":"hunter2"}',
        '{"url":"https://cdn.example.test/a?sig=","api_key":"[redacted]"}',
      ],
      [
        '{"cmd":"export TOKEN=x","password":"hunter2"}',
        '{"cmd":"export TOKEN=[redacted]","password":"[redacted]"}',
      ],
      ['{"cmd":"export TOKEN="}', '{"cmd":"export TOKEN="}'],
      ['{"cmd":"export TOKEN= ","password":"hunter2"}', '{"cmd":"export TOKEN= ","password":"[redacted]"}'],
      ["{'cmd':'export TOKEN=','password':'hunter2'}", "{'cmd':'export TOKEN=','password':'[redacted]'}"],
      [
        '{\\"cmd\\":\\"export TOKEN=\\",\\"password\\":\\"hunter2\\"}',
        '{\\"cmd\\":\\"export TOKEN=\\",\\"password\\":\\"[redacted]\\"}',
      ],
      ['RUN echo "export TOKEN=" > f', 'RUN echo "export TOKEN=" > f'],
      ['RUN echo "enter password: " > f', 'RUN echo "enter password: " > f'],
    ];
    for (const [input, expected] of cases) {
      expectCompleteBoundedAndIdempotent(input, expected);
      expect(findOpenSecretConstruct(redactor.redactPrefix(input))).toBeUndefined();
    }
    expect(JSON.parse(redactor.redactString('{"cmd":"export TOKEN=","password":"hunter2"}'))).toEqual({
      cmd: "export TOKEN=",
      password: "[redacted]",
    });
    expect(
      JSON.parse(redactor.redactString('{"url":"https://cdn.example.test/a?sig=","api_key":"hunter2"}')),
    ).toEqual({
      url: "https://cdn.example.test/a?sig=",
      api_key: "[redacted]",
    });
  });

  test("still masks real quoted values, escaped inner quotes, and prose with contractions", () => {
    expectCompleteBoundedAndIdempotent(
      '{"cmd":"export TOKEN=\\"hunter2\\"","password":"p"}',
      '{"cmd":"export TOKEN=[redacted]","password":"[redacted]"}',
    );
    expectCompleteBoundedAndIdempotent(
      '{"cmd":"export TOKEN=\'hunter2\'","password":"p"}',
      '{"cmd":"export TOKEN=[redacted]","password":"[redacted]"}',
    );
    expectCompleteBoundedAndIdempotent("Can't connect: TOKEN='hunter2'", "Can't connect: TOKEN=[redacted]");
    expectCompleteBoundedAndIdempotent(
      'WARNING: unbalanced " on line 1; TOKEN="hunter2"',
      'WARNING: unbalanced " on line 1; TOKEN=[redacted]',
    );
    expectCompleteBoundedAndIdempotent(
      'WARNING: unbalanced " on line 1; TOKEN=" hunter2"',
      'WARNING: unbalanced " on line 1; TOKEN=[redacted]',
    );
    expectCompleteBoundedAndIdempotent(
      'WARNING: unbalanced " on line 1; TOKEN=",hunter2"',
      'WARNING: unbalanced " on line 1; TOKEN=[redacted]',
    );
    expectCompleteBoundedAndIdempotent(
      'WARNING: unbalanced " on line 1; TOKEN="hunter2": failed',
      'WARNING: unbalanced " on line 1; TOKEN=[redacted] failed',
    );
  });
});

describe("empty quoted values under secret-named keys (#3198)", () => {
  test("preserves empty quoted strings in text, YAML, assignments, and JSON", () => {
    const unchanged = [
      'API_TOKEN: ""',
      "API_TOKEN: ''",
      'API_TOKEN=""',
      "API_TOKEN=''",
      '{"api_token": ""}',
      "{'api_token': ''}",
      '{\\"api_token\\": \\"\\"}',
      '?sig=""',
      'Write API_TOKEN: "" for an empty value.',
      JSON.stringify({ suggestion: 'Write API_TOKEN: "" for an empty value.' }),
    ];
    for (const input of unchanged) {
      expectCompleteBoundedAndIdempotent(input, input);
    }
  });

  test("still masks non-empty values and empty quotes with a shell-word suffix", () => {
    expectCompleteBoundedAndIdempotent('API_TOKEN: " "', 'API_TOKEN: "[redacted]"');
    expectCompleteBoundedAndIdempotent('API_TOKEN=""suffix', "API_TOKEN=[redacted]");
    expectCompleteBoundedAndIdempotent(
      '{"cmd":"export TOKEN=\\"\\"","password":"hunter2"}',
      '{"cmd":"export TOKEN=\\"\\"","password":"[redacted]"}',
    );
  });
});

describe("escaped quotes in JSON log text (#3010)", () => {
  test("keeps JSON parseable when an embedded assignment or query ends before an escaped quote", () => {
    const payloads: readonly Record<string, string>[] = [
      { msg: 'token=a"' },
      { msg: 'token=a\\"' },
      { msg: "token=a\\" },
      { msg: "token=\\", password: "hunter2" },
      { msg: 'token=a"b', password: "hunter2" },
      { msg: 'token="hunter2', other: "ok" },
      { msg: 'token="' },
      { url: 'https://cdn.example.test/?sig=a"', other: "ok" },
    ];
    for (const payload of payloads) {
      const input = JSON.stringify(payload);
      const output = redactor.redactString(input);
      expect(() => JSON.parse(output), `invalid JSON for ${input}: ${output}`).not.toThrow();
      expect(output).not.toContain("hunter2");
      expect(redactor.redactStringBounded?.(input, BOUND)).toBe(output);
      expect(redactor.redactString(output)).toBe(output);
    }
    expect(JSON.parse(redactor.redactString(JSON.stringify({ msg: 'token=a"' })))).toEqual({
      msg: 'token=[redacted]"',
    });
  });
});

describe("single-pass idempotence for adjacent constructs (#3008)", () => {
  test("masks a quoted member immediately after a masked span on the first pass", () => {
    const cases: readonly [string, string][] = [
      ['token=a"password":"hunter2"', 'token=[redacted]"password":"[redacted]"'],
      ['token=a\\"password\\":\\"hunter2\\"', 'token=[redacted]\\"password\\":\\"[redacted]\\"'],
      ['Bearer tok123"password":"hunter2"', 'Bearer [redacted]"password":"[redacted]"'],
      ['?sig=abc"password":"hunter2"', '?sig=[redacted]"password":"[redacted]"'],
      ['{"token":a"password":"hunter2"}', '{"token":"[redacted]""password":"[redacted]"}'],
    ];
    for (const [input, expected] of cases) {
      expectCompleteBoundedAndIdempotent(input, expected);
    }
    // Ordinary quoted prose with a word immediately before the quote stays untouched.
    expectCompleteBoundedAndIdempotent('word"password":"hunter2"', 'word"password":"hunter2"');
  });
});

describe("linear Bearer scanning (#3009)", () => {
  test("scans repeated invalid Bearer introducers in linear time", () => {
    const unit = "Bearer.Bearer-Bearer/Bearer+Bearer~";
    const input = unit.repeat(Math.ceil(160_000 / unit.length)).slice(0, 160_000);
    const started = performance.now();
    expect(redactor.redactString(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(1_000);

    // Valid Bearer tokens and prose still behave normally.
    expectCompleteBoundedAndIdempotent(
      "Authorization: Bearer eyJhbGci.123",
      "Authorization: Bearer [redacted]",
    );
    expectCompleteBoundedAndIdempotent(
      "Bearer token expected in the Authorization header",
      "Bearer token expected in the Authorization header",
    );
  });
});

describe("YAML block scalar secrets (#2993)", () => {
  test("masks block scalar content while keeping the indicator and valid YAML", () => {
    for (const header of ["|", "|-", "|+", "|2", "|2-", "|-2", ">", ">-", ">+", ">2", "| # comment"]) {
      const input = `db_password: ${header}\n  hunter2-secret\n  line-two\nother: x\n`;
      const expected = `db_password: ${header}\n  [redacted]\nother: x\n`;
      expectCompleteBoundedAndIdempotent(input, expected);
      const parsed = Bun.YAML.parse(redactor.redactString(input)) as Record<string, unknown>;
      expect(parsed.other).toBe("x");
      expect(String(parsed.db_password)).toContain("[redacted]");
    }
  });

  test("masks PEM private key blocks, nested keys, list items, and adjacent secrets", () => {
    const pem =
      "private_key: |-\n  -----BEGIN PRIVATE KEY-----\n  MIIEvgIBADANBgkqhkiG9w0BAQEF\n  -----END PRIVATE KEY-----\n";
    expectCompleteBoundedAndIdempotent(pem, "private_key: |-\n  [redacted]\n");

    const nested =
      "services:\n  web:\n    db_password: |\n      hunter2\n\n      more-secret\n    other: ok\n";
    expectCompleteBoundedAndIdempotent(
      nested,
      "services:\n  web:\n    db_password: |\n      [redacted]\n    other: ok\n",
    );

    const listItem = "- api_key: |\n    hunter2\n  other: ok\n";
    expectCompleteBoundedAndIdempotent(listItem, "- api_key: |\n    [redacted]\n  other: ok\n");

    const adjacent = "db_password: |\n  hunter2\napi_token: second-secret\n";
    expectCompleteBoundedAndIdempotent(adjacent, "db_password: |\n  [redacted]\napi_token: [redacted]\n");

    // Empty block scalar has no value bytes and stays unchanged.
    expectCompleteBoundedAndIdempotent("db_password: |\nother: x\n", "db_password: |\nother: x\n");
    expectCompleteBoundedAndIdempotent("db_password: |", "db_password: |");
  });

  test("keeps YAML block continuation suppressed across fragment splits", () => {
    const opener = "  db_password: |\n";
    const open = findOpenSecretConstruct(redactor.redactPrefix(opener));
    expect(open).toBeDefined();
    if (open === undefined) return;
    const continuation = startSecretContinuation(opener, open);
    expect(continuation).toBeDefined();
    if (continuation === undefined) return;
    // Split a 4-space indented line across three fragments: `"  "`, `"  sec"`, `"ret-tail"`.
    const step1 = continueSecretValue(continuation, "  ", "fragment");
    expect(step1.closedAt).toBe(-1);
    const step2 = continueSecretValue(step1.state, "  sec", "fragment");
    expect(step2.closedAt).toBe(-1);
    const step3 = continueSecretValue(step2.state, "ret-tail", "line");
    expect(step3.closedAt).toBe(-1);
    // Next line at key indent closes the block at offset 0.
    const step4 = continueSecretValue(step3.state, "  other: x", "line");
    expect(step4.closedAt).toBe(0);
  });
});

describe("open multiline constructs adjacent to Bearer or signed queries (#3012)", () => {
  test("keeps the opener visible in prefix mode and fails closed idempotently", () => {
    const cases = [
      'Bearer password="first',
      'Authorization: Bearer DB_PASSWORD: "first',
      'Bearer\npassword="first',
      '?sig=password="first',
    ];
    for (const prefix of cases) {
      const prefixOut = redactor.redactPrefix(prefix);
      const open = findOpenSecretConstruct(prefixOut);
      expect(open, prefix).toBeDefined();
      if (open === undefined) continue;
      expect(open.quote).toBe('"');
      const closed = maskOpenSecretConstruct(prefixOut, open);
      expect(closed).not.toContain("first");
      expect(redactor.redactString(closed)).toBe(closed);
      expect(redactor.redactString(prefix)).toBe(closed);
    }
  });
});

describe("linear reading of escaped text", () => {
  test.each([
    ["a run of backslashes", `password=${"\\".repeat(200_000)}"x"`],
    ["repeated encoded assignments", `"${"a\\npassword='b' ".repeat(12_000)}"`],
    ["repeated shell words", `password='abc'"def" `.repeat(10_000)],
    ["repeated YAML apostrophes", `password: 'a${"''b\n".repeat(50_000)}`],
  ])("masks %s in linear time", (_, input) => {
    const started = performance.now();
    expect(createRedactor("secrets").redactString(input)).toContain("[redacted]");
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
