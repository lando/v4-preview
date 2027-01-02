import { describe, expect, test } from "bun:test";
import { redactBoundedJsonValue, stringifyBoundedJson } from "@lando/mcp/bounded-json";
import { MAX_OUTBOUND_QUEUED_BYTES } from "@lando/mcp/stdio-limits";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import { McpTransportError } from "@lando/sdk/errors";
import {
  BoundText,
  LandofileSourceTree,
  SchemaKnownSecretsOnlyAnnotationId,
  SecretRef,
  TaggedErrorJson,
} from "@lando/sdk/schema";
import { REDACTED, createRedactor } from "@lando/sdk/secrets";
import { Cause, Effect, Option, Schema } from "effect";

describe("bounded MCP JSON", () => {
  test("masks known secrets only, without relaxing normal or secret-named fields", async () => {
    const knownOnly = Schema.String.annotate({ [SchemaKnownSecretsOnlyAnnotationId]: true });
    const policy = structuralRedaction(
      Schema.Struct({
        targets: Schema.Array(Schema.Struct({ url: knownOnly })),
        note: Schema.String,
        secrets: Schema.Array(knownOnly),
      }),
    );
    const redactor = createStandaloneRedactor("secrets", { redactionTokens: ["registered-value"] });
    const text = "/search?token=abc&input=registered-value";
    const value = { targets: [{ url: text }], note: text, secrets: [text] };
    expect(await Effect.runPromise(redactBoundedJsonValue(value, redactor, "result", policy))).toEqual({
      targets: [{ url: `/search?token=abc&input=${REDACTED}` }],
      note: `/search?token=${REDACTED}&input=${REDACTED}`,
      secrets: [REDACTED],
    });
  });

  test("masks inline mount content exactly as value redaction does", async () => {
    // Given
    const redactor = createRedactor("secrets", { values: [] });
    const value = {
      mounts: [
        {
          type: "inline",
          target: "/etc/php.ini",
          content: "memory_limit = 1G\n",
          mode: 0o444,
          readOnly: true,
        },
      ],
    };
    // When
    const projected = await Effect.runPromise(redactBoundedJsonValue(value, redactor, "inline payload"));
    // Then
    expect(JSON.stringify(projected)).not.toContain("memory_limit");
    expect(projected).toEqual(JSON.parse(JSON.stringify(redactor.redactValue(value))));
  });

  test("keeps whole references under secret names exactly as value redaction does", async () => {
    const redactor = createRedactor("secrets", { values: ["${REGISTERED}"] });
    const environment = {
      STORE_TOKEN: "${secret:DB_PASSWORD}",
      ESCAPED_TOKEN: "$${secret:DB_PASSWORD}",
      SHELL_TOKEN: "${DB_PASSWORD}",
      PATH_TOKEN: "{{ services.database.creds.password }}",
    };
    const value = {
      environment: {
        ...environment,
        BARE_TOKEN: "$ecret",
        DEFAULT_TOKEN: "${DB_PASSWORD:-hunter2}",
        REGISTERED_TOKEN: "${REGISTERED}",
        DB_PASSWORD: "hunter2",
      },
    };
    const projected = await Effect.runPromise(redactBoundedJsonValue(value, redactor, "references"));
    expect(projected).toEqual({
      environment: {
        ...environment,
        BARE_TOKEN: REDACTED,
        DEFAULT_TOKEN: REDACTED,
        REGISTERED_TOKEN: REDACTED,
        DB_PASSWORD: REDACTED,
      },
    });
    expect(projected).toEqual(JSON.parse(JSON.stringify(redactor.redactValue(value))));
  });

  test("judges a user-chosen name exactly as value redaction does", async () => {
    const redactor = createRedactor("secrets");
    const policy = structuralRedaction(LandofileSourceTree);
    const service = {
      command: "npm start",
      environment: { DB_PASSWORD: "hunter2" },
      secrets: [{ source: "db_password", content: "hunter2" }],
      "x-note": "kept",
      bogus: 7,
    };
    const project = (value: unknown) =>
      Effect.runPromise(redactBoundedJsonValue(value, redactor, "names", policy));
    const shown = (name: string) => ({
      services: {
        [name]: { ...service, environment: { DB_PASSWORD: REDACTED }, secrets: [REDACTED] },
      },
    });
    for (const name of ["web", "auth-token"]) {
      const value = { services: { [name]: service } };
      expect(await project(value)).toEqual(shown(name));
      expect(redactValueWithPolicy(redactor, policy, value)).toEqual(shown(name));
    }
    const misplaced = { services: { password: "hunter2" }, tooling: { "reset-password": "npm run reset" } };
    expect(await project(misplaced)).toEqual({ ...misplaced, services: { password: REDACTED } });
  });

  test("judges the secrets a service reads exactly as value redaction does", async () => {
    const redactor = createRedactor("secrets");
    const policy = structuralRedaction(LandofileSourceTree);
    const document = (text: string) => {
      const secrets = ["db", "${secret:NPM_TOKEN}", text, { source: text, target: "x" }];
      return { services: { web: { secrets, build: { secrets } } } };
    };
    const value = document("x${secret:DB}hunter2");
    const shown = document(REDACTED);
    expect(await Effect.runPromise(redactBoundedJsonValue(value, redactor, "grants", policy))).toEqual(shown);
    expect(redactValueWithPolicy(redactor, policy, value)).toEqual(shown);
  });

  test("masks a number that spells a known secret where the schema takes text", async () => {
    const redactor = createRedactor("secrets", { values: ["78124321"] });
    const policy = structuralRedaction(LandofileSourceTree);
    const service = (secret: string | number) => ({
      environment: { MYSQL_PASS: secret, PORT: 8080 },
      port: 78_124_321,
    });
    const value = { services: { web: service(78_124_321) } };
    const shown = { services: { web: service(REDACTED) } };
    expect(await Effect.runPromise(redactBoundedJsonValue(value, redactor, "numbers", policy))).toEqual(
      shown,
    );
    expect(redactValueWithPolicy(redactor, policy, value)).toEqual(shown);
  });

  test("matches native JSON string semantics for astral and surrogate strings", async () => {
    // Given
    const value = {
      astral: "before 😀 𝄞 after",
      loneHigh: "\ud800",
      loneLow: "\udfff",
      escaped: 'quote " slash \\ controls \b\t\n\f\r\u0000',
    };

    // When
    const encoded = await Effect.runPromise(stringifyBoundedJson(value, "test payload"));

    // Then
    expect(encoded).toBe(JSON.stringify(value));
  });

  test("rejects accessors and toJSON without executing them", async () => {
    // Given
    let getterCalls = 0;
    let toJsonCalls = 0;
    const accessor = {
      get value(): string {
        getterCalls += 1;
        return "not-read";
      },
    };
    const customJson = {
      toJSON: () => {
        toJsonCalls += 1;
        return { leaked: true };
      },
    };

    // When
    const accessorExit = await Effect.runPromiseExit(stringifyBoundedJson(accessor, "accessor payload"));
    const toJsonExit = await Effect.runPromiseExit(stringifyBoundedJson(customJson, "toJSON payload"));

    // Then
    expect(accessorExit._tag).toBe("Failure");
    expect(toJsonExit._tag).toBe("Failure");
    expect(getterCalls).toBe(0);
    expect(toJsonCalls).toBe(0);
  });

  test("enforces the aggregate retained serialization budget", async () => {
    // Given
    let trailingGetterCalls = 0;
    const value = {
      chunks: Array.from({ length: 9 }, () => "x".repeat(1_000_000)),
      get trailing(): string {
        trailingGetterCalls += 1;
        return "not-read";
      },
    };

    // When
    const exit = await Effect.runPromiseExit(stringifyBoundedJson(value, "aggregate payload"));

    // Then
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(McpTransportError);
      expect(error.message).toContain("8 MiB");
    }
    expect(trailingGetterCalls).toBe(0);
  });

  test("redacts secret keys and values before returning serialized data", async () => {
    // Given
    const secret = "known-secret-material";
    const redactor = createRedactor("secrets", { values: [secret] });
    const value = {
      [secret]: "ordinary-value",
      apiToken: "different-secret",
      message: `value=${secret}`,
    };

    // When
    const redacted = await Effect.runPromise(redactBoundedJsonValue(value, redactor, "secret payload"));
    const encoded = JSON.stringify(redacted);

    // Then
    expect(new TextEncoder().encode(encoded).byteLength).toBeLessThan(MAX_OUTBOUND_QUEUED_BYTES);
    expect(encoded).toContain("[redacted]");
    expect(encoded).not.toContain(secret);
    expect(encoded).not.toContain("different-secret");
  });

  test("keeps a count of tokens and masks a number under any other secret name", async () => {
    // Given
    const value = { total_tokens: 1234, max_tokens: "4096", access_token: 1234 };

    // When
    const redacted = await Effect.runPromise(
      redactBoundedJsonValue(value, createRedactor("secrets"), "usage payload"),
    );

    // Then
    expect(redacted).toEqual({
      total_tokens: 1234,
      max_tokens: "4096",
      access_token: "[redacted]",
    });
  });

  test("masks a registered number even where it is a count of tokens", async () => {
    // Given
    const redactor = createRedactor("secrets", { values: ["128000"] });

    // When
    const redacted = await Effect.runPromise(
      redactBoundedJsonValue({ max_tokens: 128000, total_tokens: 7 }, redactor, "usage payload"),
    );

    // Then
    expect(redacted).toEqual({ max_tokens: "[redacted]", total_tokens: 7 });
  });

  test("judges a count under a user-chosen name exactly as value redaction does", async () => {
    const policy = structuralRedaction(LandofileSourceTree);
    const document = (count: string | number, seed: string | number) => ({
      services: {
        "auth-token": {
          environment: { MAX_TOKENS: count },
          build: { args: { LANDO_SECRET_SEED_TOKENS: seed } },
        },
      },
      tooling: { "reset-password": { flags: { "max-tokens": { default: count } } } },
    });
    for (const [values, count] of [
      [[], 128_000],
      [["128000"], REDACTED],
    ] as const) {
      const redactor = createRedactor("secrets", { values });
      const value = document(128_000, 64_000_001);
      const projected = await Effect.runPromise(redactBoundedJsonValue(value, redactor, "counts", policy));
      expect(projected).toEqual(document(count, REDACTED));
      expect(redactValueWithPolicy(redactor, policy, value)).toEqual(document(count, REDACTED));
    }
  });

  test("charges omitted properties against the aggregate traversal budget", async () => {
    // Given
    const omittedKey = "x".repeat(MAX_OUTBOUND_QUEUED_BYTES + 1);
    const value = { [omittedKey]: undefined };

    // When
    const exit = await Effect.runPromiseExit(stringifyBoundedJson(value, "omitted property payload"));

    // Then
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(McpTransportError);
      expect(error.message).toContain("8 MiB");
    }
  });

  test.each([false, true])(
    "bounds canonical redaction expansion (known secrets only: %s)",
    async (knownOnly) => {
      // Given
      const canonical = createRedactor("secrets", { values: ["a"] });
      let legacyCalls = 0;
      const redactor = {
        ...canonical,
        redactString: (text: string) => {
          legacyCalls += 1;
          return canonical.redactString(text);
        },
        redactKnown: (text: string) => {
          legacyCalls += 1;
          return canonical.redactKnown?.(text) ?? canonical.redactString(text);
        },
      };
      const policy = knownOnly
        ? structuralRedaction(Schema.String.annotate({ [SchemaKnownSecretsOnlyAnnotationId]: true }))
        : undefined;

      // When
      const exit = await Effect.runPromiseExit(
        stringifyBoundedJson("a".repeat(900_000), "expanded secret payload", redactor, policy),
      );

      // Then
      expect(exit._tag).toBe("Failure");
      expect(legacyCalls).toBe(0);
    },
  );

  test("rejects object and array proxies without invoking traps", async () => {
    // Given
    let trapCalls = 0;
    const traps: ProxyHandler<object> = {
      get: () => {
        trapCalls += 1;
        return undefined;
      },
      getOwnPropertyDescriptor: () => {
        trapCalls += 1;
        return undefined;
      },
      getPrototypeOf: () => {
        trapCalls += 1;
        return null;
      },
      ownKeys: () => {
        trapCalls += 1;
        return [];
      },
    };
    const objectProxy = new Proxy({}, traps);
    const arrayProxy = new Proxy([], traps);

    // When
    const objectExit = await Effect.runPromiseExit(stringifyBoundedJson(objectProxy, "object proxy"));
    const arrayExit = await Effect.runPromiseExit(stringifyBoundedJson(arrayProxy, "array proxy"));

    // Then
    expect(objectExit._tag).toBe("Failure");
    expect(arrayExit._tag).toBe("Failure");
    expect(trapCalls).toBe(0);
  });

  test("rejects arrays with custom prototypes without invoking inherited toJSON", async () => {
    // Given
    let toJsonCalls = 0;
    const value = ["safe"];
    Object.setPrototypeOf(value, {
      ...Array.prototype,
      toJSON: () => {
        toJsonCalls += 1;
        return ["unsafe"];
      },
    });

    // When
    const exit = await Effect.runPromiseExit(stringifyBoundedJson(value, "custom array"));

    // Then
    expect(exit._tag).toBe("Failure");
    expect(toJsonCalls).toBe(0);
  });

  test("does not reserve the full serialization budget for a small payload", async () => {
    // Given
    const fixture = new URL("./fixtures/bounded-json-memory.ts", import.meta.url);

    // When
    const child = Bun.spawn({ cmd: [process.execPath, fixture.pathname], stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    // Then
    expect(exitCode, stderr).toBe(0);
    const result: unknown = JSON.parse(stdout);
    expect(result).toEqual({ encoded: '{"ok":true}', retainedArrayBufferBytes: expect.any(Number) });
    if (
      result === null ||
      typeof result !== "object" ||
      !("retainedArrayBufferBytes" in result) ||
      typeof result.retainedArrayBufferBytes !== "number"
    ) {
      throw new Error("memory fixture returned an invalid result");
    }
    expect(result.retainedArrayBufferBytes).toBeLessThan(1 * 1_024 * 1_024);
  });

  test("keeps schema-fixed literals and declared keys while redacting free text", async () => {
    // Given
    const redactor = createRedactor("secrets", { values: ["tooling", "kind", "value"] });
    const schema = Schema.Struct({
      kind: Schema.Literals(["tooling", "plugin"]),
      message: Schema.String,
      items: Schema.Array(Schema.Struct({ kind: Schema.Literal("tooling"), message: Schema.String })),
    });

    // When
    const redacted = await Effect.runPromise(
      redactBoundedJsonValue(
        {
          kind: "tooling",
          message: "tooling value",
          items: [{ kind: "tooling", message: "tooling" }],
          value: "tooling",
        },
        redactor,
        "literal payload",
        structuralRedaction(schema),
      ),
    );

    // Then
    expect(redacted).toEqual({
      kind: "tooling",
      message: `${REDACTED} ${REDACTED}`,
      items: [{ kind: "tooling", message: REDACTED }],
      [REDACTED]: REDACTED,
    });
  });

  test("redacts dynamic keys and keeps schema-fixed secret-key literals", async () => {
    // Given
    const redactor = createRedactor("secrets", { values: ["dynamic-key", "none"] });
    const literal = Schema.Struct({ password: Schema.Literal("none") });

    // When
    const dynamic = await Effect.runPromise(
      redactBoundedJsonValue(
        { "dynamic-key": "fixed" },
        redactor,
        "dynamic payload",
        structuralRedaction(Schema.Record(Schema.String, Schema.String)),
      ),
    );
    const secret = await Effect.runPromise(
      redactBoundedJsonValue({ password: "none" }, redactor, "literal secret", structuralRedaction(literal)),
    );

    // Then
    expect(dynamic).toEqual({ [REDACTED]: "fixed" });
    expect(secret).toEqual({ password: "none" });
  });

  test("disambiguates colliding redacted dynamic keys instead of emitting duplicate JSON keys (#3016)", async () => {
    const redactor = createRedactor("secrets", { values: ["first-canary", "second-canary"] });
    const policy = structuralRedaction(Schema.Record(Schema.String, Schema.String));
    const payload = {
      "app.first-canary": "one",
      "app.second-canary": "two",
      [`app.${REDACTED}`]: "verbatim",
    };

    const json = await Effect.runPromise(stringifyBoundedJson(payload, "colliding keys", redactor, policy));
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(parsed).toEqual({
      [`app.${REDACTED} (2)`]: "one",
      [`app.${REDACTED} (3)`]: "two",
      [`app.${REDACTED}`]: "verbatim",
    });
    expect(await Effect.runPromise(stringifyBoundedJson(parsed, "colliding keys", redactor, policy))).toBe(
      json,
    );
  });

  test("keeps ambiguous unions redacted", async () => {
    // Given
    const redactor = createRedactor("secrets", { values: ["tooling"] });
    const ambiguous = Schema.Union([Schema.Literal("tooling"), Schema.String]);

    // When
    const redacted = await Effect.runPromise(
      redactBoundedJsonValue("tooling", redactor, "ambiguous payload", structuralRedaction(ambiguous)),
    );

    // Then
    expect(redacted).toBe(REDACTED);
  });

  test("keeps rejecting proxies and accessors when a policy is present", async () => {
    // Given
    let getterCalls = 0;
    const accessor = {
      get value(): string {
        getterCalls += 1;
        return "not-read";
      },
    };
    const policy = structuralRedaction(Schema.Unknown);

    // When
    const accessorExit = await Effect.runPromiseExit(
      stringifyBoundedJson(accessor, "accessor payload", undefined, policy),
    );
    const proxyExit = await Effect.runPromiseExit(
      stringifyBoundedJson(new Proxy({}, {}), "proxy payload", undefined, policy),
    );

    // Then
    expect(accessorExit._tag).toBe("Failure");
    expect(proxyExit._tag).toBe("Failure");
    expect(getterCalls).toBe(0);
  });
});

describe("bounded MCP JSON applies one secret-named-field rule", () => {
  const redactor = createRedactor("secrets");

  test("masks free text and record entries while keeping typed facts", async () => {
    // Given a typed number and one the schema cannot type, both secret-named.
    const schema = Schema.Struct({
      password: Schema.String,
      secretRedaction: Schema.Boolean,
      missingToken: Schema.Null,
      apiToken: Schema.Number,
      secretCount: Schema.Unknown,
      secretAnswers: Schema.Record(Schema.String, Schema.String),
    });
    // When
    const redacted = await Effect.runPromise(
      redactBoundedJsonValue(
        {
          password: "hunter2",
          secretRedaction: true,
          missingToken: null,
          apiToken: 12345,
          secretCount: 7,
          secretAnswers: { q1: "hunter2" },
        },
        redactor,
        "secret field payload",
        structuralRedaction(schema),
      ),
    );
    // Then the typed number survives so `outputSchema` still accepts the envelope.
    expect(redacted).toEqual({
      password: REDACTED,
      secretRedaction: true,
      missingToken: null,
      apiToken: 12345,
      secretCount: REDACTED,
      secretAnswers: { q1: REDACTED },
    });
    expect(Schema.is(schema)(redacted)).toBe(true);
  });

  test("keeps a secret descriptor and walks a declared object field by field", async () => {
    // Given
    const schema = Schema.Struct({
      password: SecretRef,
      credential: Schema.Struct({ value: Schema.String }),
    });
    // When
    const redacted = await Effect.runPromise(
      redactBoundedJsonValue(
        {
          password: { _tag: "SecretRef", reference: "DB_PASSWORD" },
          credential: { value: "hunter2" },
        },
        redactor,
        "descriptor payload",
        structuralRedaction(schema),
      ),
    );
    // Then
    expect(redacted).toEqual({
      password: { _tag: "SecretRef", reference: "DB_PASSWORD" },
      credential: { value: REDACTED },
    });
  });

  test("keeps an array's type and masks BoundText literal parts under a secret key", async () => {
    // Given
    const schema = Schema.Struct({
      tokenParts: Schema.Array(Schema.String),
      password: BoundText,
    });
    // When
    const redacted = await Effect.runPromise(
      redactBoundedJsonValue(
        {
          tokenParts: ["hunter2", "hunter2"],
          password: {
            _tag: "BoundText",
            parts: ["literal-bytes", { reference: "DB_PASSWORD", encoding: "raw" }],
          },
        },
        redactor,
        "bound text payload",
        structuralRedaction(schema),
      ),
    );
    // Then
    expect(redacted).toEqual({
      tokenParts: [REDACTED, REDACTED],
      password: {
        _tag: "BoundText",
        parts: [REDACTED, { reference: "DB_PASSWORD", encoding: "raw" }],
      },
    });
  });

  test("keeps a tagged error's own diagnostic fields readable and masks a registered value", async () => {
    // Given a failure envelope position the error rest value holds names and ids.
    const error = {
      _tag: "SecretNotFoundError",
      message: "Missing secret.",
      remediation: "Create the named secret.",
      secret: "MISSING_SECRET",
      commandToken: "app:list:share",
      registryToken: "registered-token",
    };
    const schema = Schema.Struct({ error: TaggedErrorJson });
    // When
    const encoded = await Effect.runPromise(
      stringifyBoundedJson(
        { error },
        "diagnostic payload",
        createRedactor("secrets", { values: ["registered-token"] }),
        structuralRedaction(schema),
      ),
    );
    // Then registered bytes still mask; the name rule no longer hides remediation.
    expect(JSON.parse(encoded)).toEqual({ error: { ...error, registryToken: REDACTED } });
  });
});

test("masks a value stored with literal escapes and keeps the lines around it", async () => {
  const redactor = createStandaloneRedactor("secrets", {
    redactionTokens: [String.raw`KEY\nab7\"c9\nEND`, "nightly7x"],
  });
  const projected = await Effect.runPromise(
    redactBoundedJsonValue(
      {
        warnings: ['start\nKEY\nab7"c9\nEND\ndone', "build\nightly7x"],
        stdout: "PASSWORD=hunter2\nnpm run seed\n",
      },
      redactor,
      "stored escapes",
    ),
  );
  expect(projected).toEqual({
    warnings: [`start\n${REDACTED}\ndone`, "build\nightly7x"],
    stdout: `PASSWORD=${REDACTED}\nnpm run seed\n`,
  });
});

test("rejects a proxy under a secret-named key before classifying it", async () => {
  // Given a secret-keyed value that is a proxy, live and revoked.
  let trapCalls = 0;
  const traps: ProxyHandler<object> = {
    get: () => {
      trapCalls += 1;
      return undefined;
    },
    getOwnPropertyDescriptor: () => {
      trapCalls += 1;
      return undefined;
    },
    getPrototypeOf: () => {
      trapCalls += 1;
      return null;
    },
    ownKeys: () => {
      trapCalls += 1;
      return [];
    },
  };
  const live = new Proxy({}, traps);
  const revoked = Proxy.revocable({ value: "hunter2" }, {});
  revoked.revoke();
  const redactor = createRedactor("secrets");
  const policy = structuralRedaction(
    Schema.Struct({
      password: Schema.Struct({ value: Schema.String }),
      tokenParts: Schema.Array(Schema.String),
    }),
  );
  // When
  const liveExit = await Effect.runPromiseExit(
    stringifyBoundedJson({ password: live }, "secret proxy", redactor, policy),
  );
  const revokedExit = await Effect.runPromiseExit(
    stringifyBoundedJson({ password: revoked.proxy }, "revoked proxy", redactor, policy),
  );
  const elementExit = await Effect.runPromiseExit(
    stringifyBoundedJson({ tokenParts: [live] }, "secret array element", redactor, policy),
  );
  // Then classification never ran a trap, and every proxy fails closed.
  expect(liveExit._tag).toBe("Failure");
  expect(revokedExit._tag).toBe("Failure");
  expect(elementExit._tag).toBe("Failure");
  expect(trapCalls).toBe(0);
});
