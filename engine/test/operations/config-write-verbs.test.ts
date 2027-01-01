import { describe, expect, test } from "bun:test";
import { ConfigError, NotImplementedError } from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import { type ValidationIssue, validationIssue, validationIssuesFromCause } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { configYamlSyntax } from "../../src/config-write/document.ts";
import { runSetVerb, runUnsetVerb } from "../../src/config-write/verbs.ts";
import { writeValidationErrorFromIssues } from "../../src/config-write/write-core.ts";

const file = "/tmp/.lando.yml";
const decode = (input: unknown) =>
  Schema.decodeUnknownResult(Schema.Struct({ name: Schema.String, port: Schema.optionalKey(Schema.Number) }))(
    input,
    { errors: "all" },
  ).pipe(Result.mapError((cause) => validationIssuesFromCause(cause)));

const fixture = () => {
  const calls: string[] = [];
  const writes: Array<{ file: string; text: string }> = [];
  return {
    calls,
    writes,
    io: {
      file,
      readText: Effect.sync(() => {
        calls.push("read");
        return "name: app\nport: 80\n";
      }),
      syntax: configYamlSyntax,
      configCommand: "lando config",
      decode,
      writeText: (file: string, text: string) =>
        Effect.sync(() => {
          calls.push("write");
          writes.push({ file, text });
        }),
    },
  };
};

describe("config write verbs", () => {
  test("a scalar definition keeps its anchor, token spacing and comment", async () => {
    const { io, writes } = fixture();
    const source = "name: &label    old # label\r\ncopy: *label\r\n";
    const result = await Effect.runPromise(
      runSetVerb({ ...io, readText: Effect.succeed(source), key: "name", raw: "new", dryRun: false }),
    );
    expect(result.affectedPaths).toEqual(["name", "copy"]);
    expect(writes).toEqual([{ file, text: source.replace("old", "new") }]);
  });
  test.each(["set", "unset"] as const)(
    "%s refuses literal merge segments even when the key is absent",
    async (verb) => {
      const { io, writes } = fixture();
      const input = { ...io, key: 'options["<<"].image', dryRun: false };
      const result = await Effect.runPromise(
        Effect.result(verb === "set" ? runSetVerb({ ...input, raw: "caddy" }) : runUnsetVerb(input)),
      );
      expect(Result.isFailure(result) && result.failure.issues).toMatchObject([
        { reason: "tag-or-merge-key", path: ["options", "<<"] },
      ]);
      expect(writes).toEqual([]);
    },
  );

  test.each(["set", "unset"] as const)("%s validates the required alias-derived field", async (verb) => {
    const { io, writes } = fixture();
    const input = {
      ...io,
      readText: Effect.succeed("defaults: &base\n  other: keep\n  name: demo\n<<: *base\n"),
      key: "defaults.name",
      dryRun: false,
    };
    const result = await Effect.runPromise(
      Effect.result(
        verb === "set" ? runSetVerb({ ...input, raw: "42", type: "number" }) : runUnsetVerb(input),
      ),
    );
    expect(Result.isFailure(result) && result.failure.issues).toMatchObject([{ path: ["name"] }]);
    expect(writes).toEqual([]);
  });

  test("a pre-existing type issue at the alias blocks another invalid value", async () => {
    const { io, writes } = fixture();
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          readText: Effect.succeed("name: demo\ndefaults: &defaults wrong\nport: &copy *defaults\n"),
          key: "defaults",
          raw: "also-wrong",
          type: "string",
          dryRun: false,
        }),
      ),
    );
    expect(Result.isFailure(result) && result.failure.issues).toMatchObject([{ path: ["port"] }]);
    expect(writes).toEqual([]);
  });

  test("a selector cannot indirectly rename the field it selected", async () => {
    const { io, writes } = fixture();
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          readText: Effect.succeed("name: demo\njobs:\n  - owner: &id weekly\n    name: *id\n"),
          key: "jobs[name=weekly].owner",
          raw: "daily",
          dryRun: false,
        }),
      ),
    );
    expect(Result.isFailure(result) && result.failure.issues).toMatchObject([
      { reason: "selected-field-change", path: ["jobs", 0, "name"] },
    ]);
    expect(writes).toEqual([]);
  });
  test("unset of a required merged key reports its source, not a missing key", async () => {
    const { io, writes } = fixture();
    const result = await Effect.runPromise(
      Effect.result(
        runUnsetVerb({
          ...io,
          readText: Effect.succeed("defaults: &base\n  name: demo\n<<: *base\n"),
          key: "name",
          dryRun: false,
        }),
      ),
    );
    expect(Result.isFailure(result) && result.failure.issues).toMatchObject([
      { reason: "merged-key", path: ["name"], message: expect.stringContaining("*base") },
    ]);
    expect(writes).toEqual([]);
  });
  test.each([
    [Schema.Number, "90", 90],
    [Schema.Boolean, "true", true],
    [Schema.Record(Schema.String, Schema.Number), '{"count":2}', { count: 2 }],
    [Schema.NullOr(Schema.Number), "null", null],
    [Schema.String, "8.0", "8.0"],
    [Schema.Union([Schema.String, Schema.Number]), "8080", "8080"],
    [Schema.Union([Schema.String, Schema.Array(Schema.String)]), '["serve"]', '["serve"]'],
    [Schema.Array(Schema.String), "[:node-install-run, dev]", [":node-install-run", "dev"]],
    [
      Schema.Record(Schema.String, Schema.String),
      "{kind: http, url: http://localhost:3000/api/hello}",
      { kind: "http", url: "http://localhost:3000/api/hello" },
    ],
    [Schema.Union([Schema.String, Schema.Array(Schema.String)]), "[:serve, dev]", "[:serve, dev]"],
    [Schema.String, "  '8.0'  ", "  '8.0'  "],
    [Schema.String, "{a: 1}", "{a: 1}"],
  ])("infers the first valid interpretation for %s and %s", async (schema, raw, expected) => {
    // Given
    const { io, writes } = fixture();
    const decodeValue = (tree: unknown) =>
      Schema.decodeUnknownResult(Schema.Struct({ value: schema }))(tree).pipe(
        Result.mapError(validationIssuesFromCause),
      );
    // When
    const result = await Effect.runPromise(
      runSetVerb({ ...io, decode: decodeValue, key: "value", raw, dryRun: false }),
    );
    // Then
    expect(result).toMatchObject({ key: "value", changed: true, affectedPaths: ["value"] });
    expect(writes.map(({ text }) => Bun.YAML.parse(text))).toMatchObject([{ value: expected }]);
  });

  test("keeps explicit string parsing authoritative on a number field", async () => {
    // Given
    const { io, writes } = fixture();
    // When
    const result = await Effect.runPromise(
      Effect.result(runSetVerb({ ...io, key: "port", raw: "90", type: "string", dryRun: false })),
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
    expect(writes).toEqual([]);
  });

  test.each(["type", "value", undefined] as const)(
    "filters only known kind mismatches (%s)",
    async (kind) => {
      // Given
      const { io } = fixture();
      const shared = validationIssue(["name"], "Existing invalid name");
      const decode = (tree: unknown) =>
        Result.fail([
          shared,
          shared,
          ...(typeof tree === "object" && tree !== null && "port" in tree && typeof tree.port === "string"
            ? [
                {
                  path: ["port"],
                  message: "Rejected text",
                  ...(kind === undefined ? {} : { kind }),
                } satisfies ValidationIssue,
              ]
            : [{ path: ["port"], message: "Port out of range", kind: "value" } satisfies ValidationIssue]),
        ]);
      // When
      const result = await Effect.runPromise(
        Effect.result(runSetVerb({ ...io, decode, key: "port", raw: "90", dryRun: true })),
      );
      // Then
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure.path).toBe("port");
        expect(result.failure.issues).toEqual(
          kind === "type"
            ? [{ path: ["port"], message: "Port out of range", kind: "value" }]
            : [
                {
                  path: ["port"],
                  message: "as text: Rejected text",
                  ...(kind === undefined ? {} : { kind }),
                },
                { path: ["port"], message: "as number: Port out of range", kind: "value" },
              ],
        );
        expect(result.failure.remediation.includes("--type")).toBe(kind !== "type");
      }
    },
  );

  test("reports identical issue sets once without parsing advice", async () => {
    const { io } = fixture();
    const issue = validationIssue(["port"], "Port is unavailable");
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          decode: () => Result.fail([issue, issue]),
          key: "port",
          raw: "90",
          dryRun: true,
        }),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.issues).toEqual([issue]);
      expect(result.failure.remediation).not.toContain("--type");
    }
  });

  test("names what the written key takes when the document schema describes it", async () => {
    const { io } = fixture();
    const issue = {
      path: ["router", "httpPort"],
      message: "Expected a value between 1 and 65535",
      kind: "value",
    } as const;
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          schema: "GlobalConfig",
          decode: () => Result.fail([issue]),
          key: "router.httpPort",
          raw: "99999999",
          type: "number",
          dryRun: true,
        }),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure.remediation).toBe(
        "`router.httpPort` takes an integer from 1 to 65535. Fix the reported issue(s), then retry the write. The file was left unchanged.",
      );
  });

  test("leads with a semantic check's own fix instead of the key's type summary", async () => {
    // Given a value the schema accepts (text) that a check past the decoder rejects
    const { io } = fixture();
    const issue = {
      path: ["commandAliases", "custom", "hi"],
      message: "Global alias hi targets app:greet, which is not a built-in or plugin command id.",
      suggestion: "Choose a built-in or installed plugin command id such as app:start.",
    } as const;
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          schema: "GlobalConfig",
          decode: () => Result.fail([issue]),
          key: "commandAliases.custom.hi",
          raw: "app:greet",
          dryRun: true,
        }),
      ),
    );
    // Then the remediation names what fits, not that the key "takes text"
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure.remediation).toBe(
        "Choose a built-in or installed plugin command id such as app:start. Fix the reported issue(s), then retry the write. The file was left unchanged.",
      );
  });

  test("does not offer a different parse when every interpretation rejects the written name", async () => {
    const { io } = fixture();
    const issue = {
      path: ["registryMirrors", "index.docker.io"],
      kind: "key-name",
      message: "Write docker.io for Docker Hub.",
    } as const;
    const decode = (tree: unknown) => {
      if (!isPlainRecord(tree) || !isPlainRecord(tree.registryMirrors)) return Result.succeed(tree);
      return Result.fail([
        ...(Array.isArray(tree.registryMirrors["index.docker.io"])
          ? [{ path: [...issue.path, 0], message: "Mirror is invalid.", kind: "value" } as const]
          : []),
        issue,
      ]);
    };
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          decode,
          schema: "GlobalConfig",
          key: 'registryMirrors["index.docker.io"]',
          raw: '["mirror.gcr.io"]',
          dryRun: true,
        }),
      ),
    );

    expect(Result.isFailure(result) && result.failure.remediation).toContain(issue.message);
    if (Result.isFailure(result)) {
      expect(result.failure.remediation).not.toContain("--type");
      expect(result.failure.remediation).not.toContain(" takes ");
    }
  });

  test("labels disagreeing refinements when both interpreted kinds are accepted", async () => {
    const { io } = fixture();
    const schema = Schema.Struct({
      port: Schema.Union([
        Schema.String.check(Schema.isPattern(/^auto$/)),
        Schema.Number.check(Schema.isGreaterThan(100)),
      ]),
    });
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          decode: (input) =>
            Schema.decodeUnknownResult(schema)(input).pipe(
              Result.mapError((cause) => validationIssuesFromCause(cause, { input })),
            ),
          key: "port",
          raw: "90",
          dryRun: true,
        }),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.issues).toEqual([
        expect.objectContaining({ kind: "value", message: expect.stringMatching(/^as text:/) }),
        expect.objectContaining({ kind: "value", message: expect.stringMatching(/^as number:/) }),
      ]);
      expect(result.failure.remediation).toContain("--type");
    }
  });

  test("retains a descendant type failure when the written key itself accepted the kind", async () => {
    const { io } = fixture();
    const schema = Schema.Struct({
      value: Schema.Union([
        Schema.String.check(Schema.isPattern(/^auto$/)),
        Schema.Struct({ port: Schema.Number }),
      ]),
    });
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          decode: (input) =>
            Schema.decodeUnknownResult(schema)(input).pipe(
              Result.mapError((cause) => validationIssuesFromCause(cause, { input })),
            ),
          key: "value",
          raw: '{"port":"bad"}',
          dryRun: true,
        }),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.issues).toEqual([
        expect.objectContaining({
          path: ["value"],
          kind: "value",
          message: expect.stringMatching(/^as text:/),
        }),
        expect.objectContaining({
          path: ["value", "port"],
          kind: "type",
          message: expect.stringMatching(/^as yaml:/),
        }),
      ]);
    }
  });

  test("tries malformed flow input only as its original text", async () => {
    // Given
    const { io } = fixture();
    const values: unknown[] = [];
    // When
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          key: "port",
          raw: "{a: 1",
          dryRun: true,
          decode: (tree) => {
            values.push(tree);
            return decode(tree);
          },
        }),
      ),
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
    expect(values).toEqual([
      { name: "app", port: "{a: 1" },
      { name: "app", port: 80 },
    ]);
    if (Result.isFailure(result)) expect(result.failure.remediation).not.toContain("--type");
  });

  test("runs afterDecode once on the winner without decoding defaults back into authored YAML", async () => {
    // Given
    const { io, writes } = fixture();
    const decodedValues: unknown[] = [];
    const winners: unknown[] = [];
    const schema = Schema.Struct({
      name: Schema.String,
      port: Schema.Number,
      enabled: Schema.optionalKey(Schema.Boolean).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    });
    // When
    await Effect.runPromise(
      runSetVerb({
        ...io,
        key: "port",
        raw: "90",
        dryRun: false,
        decode: (tree) => {
          decodedValues.push(tree);
          return Schema.decodeUnknownResult(schema)(tree).pipe(Result.mapError(validationIssuesFromCause));
        },
        afterDecode: (decoded) => {
          winners.push(decoded);
          return undefined;
        },
      }),
    );
    // Then
    expect(decodedValues).toEqual([
      { name: "app", port: "90" },
      { name: "app", port: 80 },
      { name: "app", port: 90 },
    ]);
    expect(winners).toEqual([Result.succeed({ name: "app", port: 90, enabled: true })]);
    expect(writes).toEqual([{ file, text: "name: app\nport: 90\n" }]);
  });

  test("aborts immediately when the decoder Effect fails", async () => {
    // Given
    const { io, writes } = fixture();
    const error = new ConfigError({
      message: "Decoder read failed",
      path: file,
      remediation: "Fix the fixture file so the decoder can read it.",
    });
    let attempts = 0;
    // When
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          key: "port",
          raw: "90",
          dryRun: false,
          decode: () => {
            attempts += 1;
            return Effect.fail(error);
          },
        }),
      ),
    );
    // Then
    expect(result).toEqual(Result.fail(error));
    expect(attempts).toBe(1);
    expect(writes).toEqual([]);
  });

  test.each([
    ["app", true],
    [42, true],
  ])("repairs the target despite pre-existing unrelated issues (%p)", async (name, succeeds) => {
    // Given
    const { io } = fixture();
    // When
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          readText: Effect.succeed(`name: ${name}\nport: invalid\n`),
          key: "port",
          raw: "90",
          dryRun: true,
        }),
      ),
    );
    // Then
    expect(Result.isSuccess(result)).toBe(succeeds);
    if (Result.isSuccess(result))
      expect(result.success).toMatchObject({ changed: true, affectedPaths: ["port"] });
  });

  test("set emits canonical YAML when writing a typed value", async () => {
    // Given
    const { io, writes, calls } = fixture();
    // When
    const result = await Effect.runPromise(
      runSetVerb({ ...io, key: "port", raw: "90", type: "number", dryRun: false }),
    );
    // Then
    expect(result).toMatchObject({ key: "port", changed: true, dryRun: false, affectedPaths: ["port"] });
    expect(result).not.toHaveProperty("value");
    expect(writes).toEqual([{ file, text: "name: app\nport: 90\n" }]);
    expect(calls).toEqual(["read", "write"]);
  });

  test("set skips writing when dry-running", async () => {
    // Given
    const { io, writes } = fixture();
    // When
    const result = await Effect.runPromise(
      runSetVerb({ ...io, key: "port", raw: "90", type: "number", dryRun: true }),
    );
    // Then
    expect(result).toMatchObject({ key: "port", changed: true, dryRun: true, affectedPaths: ["port"] });
    expect(result).not.toHaveProperty("value");
    expect(writes).toEqual([]);
  });

  test("set fails with file and key context when decoding rejects the mutation", async () => {
    // Given
    const { io, writes } = fixture();
    const decoded = decode({ name: "app", port: "bad" });
    const expected = writeValidationErrorFromIssues({
      file,
      path: "port",
      issues: Result.isFailure(decoded) ? decoded.failure : [],
    });
    // When
    const result = await Effect.runPromise(
      Effect.result(runSetVerb({ ...io, key: "port", raw: "bad", type: "string", dryRun: false })),
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure).toEqual(expected);
    expect(writes).toEqual([]);
  });

  test("a file-sourced set preserves an unrelated publication failure", async () => {
    const { io } = fixture();
    const publicationFailure = new NotImplementedError({
      message: "This config file cannot be replaced.",
      commandId: "config",
      remediation: "Point the command at a regular file.",
    });
    const outcome = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          key: "port",
          raw: "90",
          type: "number",
          redactValue: true,
          dryRun: false,
          writeText: () => Effect.fail(publicationFailure),
        }),
      ),
    );
    expect(outcome).toEqual(Result.fail(publicationFailure));
  });

  test("set propagates afterDecode failures before writing", async () => {
    // Given
    const { io, writes, calls } = fixture();
    const error = new ConfigError({
      message: "Rejected by policy",
      path: file,
      remediation: "Adjust the write policy fixture to allow this path.",
    });
    // When
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          key: "port",
          raw: "90",
          type: "number",
          dryRun: true,
          afterDecode: () => {
            calls.push("afterDecode");
            return error;
          },
        }),
      ),
    );
    // Then
    if (Result.isFailure(result)) expect(result.failure).toBe(error);
    expect(Result.isFailure(result)).toBe(true);
    expect(calls).toEqual(["read", "afterDecode"]);
    expect(writes).toEqual([]);
  });

  test("set propagates read failures before mutation or decoding", async () => {
    // Given
    const { io, writes } = fixture();
    const error = new ConfigError({
      message: "Read failed",
      path: file,
      remediation: "Fix permissions on the fixture file path.",
    });
    // When
    const result = await Effect.runPromise(
      Effect.result(
        runSetVerb({
          ...io,
          readText: Effect.fail(error),
          key: "",
          raw: "bad",
          type: "number",
          dryRun: false,
        }),
      ),
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure).toBe(error);
    expect(writes).toEqual([]);
  });

  test.each(["---\nname: quiet-canary", "!custom quiet-canary", "quiet-canary: .inf"])(
    "refuses a file-sourced YAML value exactly like an argument: %s",
    async (raw) => {
      const { io, writes } = fixture();
      const set = (redactValue: boolean) =>
        Effect.runPromise(
          Effect.flip(runSetVerb({ ...io, key: "name", raw, type: "yaml", redactValue, dryRun: false })),
        );
      const positional = await set(false);
      const fromFile = await set(true);
      expect(fromFile).toMatchObject({ _tag: "LandofileWriteValidationError", message: positional.message });
      expect(JSON.stringify(fromFile)).not.toContain("quiet-canary");
      expect(writes).toEqual([]);
    },
  );

  test.each(["number", "boolean", "json"] as const)(
    "a file-sourced %s failure never echoes the value",
    async (type) => {
      const { io, writes } = fixture();
      const secret = "s3cr3t-value-that-must-not-echo";
      const failure = await Effect.runPromise(
        Effect.flip(runSetVerb({ ...io, key: "port", raw: secret, type, redactValue: true, dryRun: false })),
      );
      expect(failure._tag).toBe("LandofileWriteValidationError");
      expect(JSON.stringify(failure)).not.toContain(secret);
      expect(writes).toEqual([]);
    },
  );

  test("unset rejects new issues without blaming unrelated pre-existing issues", async () => {
    // Given
    const { io, writes } = fixture();
    const existing = validationIssue(["name"], "Existing invalid name");
    const decode = (tree: unknown) =>
      Result.fail(
        typeof tree === "object" && tree !== null && "port" in tree
          ? [existing]
          : [existing, validationIssue(["port"], "Port is required")],
      );
    // When
    const result = await Effect.runPromise(
      Effect.result(runUnsetVerb({ ...io, decode, key: "port", dryRun: false })),
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.issues).toEqual([validationIssue(["port"], "Port is required")]);
    }
    expect(writes).toEqual([]);
  });
});
