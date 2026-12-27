import { describe, expect, test } from "bun:test";
import {
  type ExpressionContext,
  type ExpressionNode,
  type ExpressionTemplate,
  evaluateExpressionEither,
  evaluateTemplateEither,
  parseExpressionEither,
} from "@lando/sdk/expressions";
import { Result } from "effect";

const filePath = "/app/.lando.yml";

const parseTemplate = (source: string): ExpressionTemplate => {
  const result = parseExpressionEither(source, { filePath });
  if (Result.isFailure(result)) {
    throw result.failure;
  }
  return result.success;
};

const interpolationExpression = (source: string): ExpressionNode => {
  const template = parseTemplate(source);
  const segment = template.segments[0];
  expect(segment?.kind).toBe("InterpolationSegment");
  if (segment?.kind !== "InterpolationSegment") {
    throw new Error("expected interpolation segment");
  }
  return segment.expression;
};

const evaluateExpressionValue = (source: string, context: ExpressionContext = {}): unknown => {
  const result = evaluateExpressionEither(interpolationExpression(source), context, { filePath });
  if (Result.isFailure(result)) {
    throw result.failure;
  }
  return result.success;
};

const evaluateTemplateValue = (source: string, context: ExpressionContext = {}): unknown => {
  const result = evaluateTemplateEither(parseTemplate(source), context, { filePath });
  if (Result.isFailure(result)) {
    throw result.failure;
  }
  return result.success;
};

const evaluateExpressionFailure = (source: string, context: ExpressionContext = {}) => {
  const result = evaluateExpressionEither(interpolationExpression(source), context, { filePath });
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) {
    throw new Error("expected evaluation failure");
  }
  return result.failure;
};

const evaluateTemplateFailure = (source: string, context: ExpressionContext = {}) => {
  const result = evaluateTemplateEither(parseTemplate(source), context, { filePath });
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) {
    throw new Error("expected template evaluation failure");
  }
  return result.failure;
};

test.each([
  ['eq(env.NOPE, "1")', "NOPE"],
  ["env.A && env.B", "A"],
  ["!env.A", "A"],
  ["boolean(env.A)", "A"],
  ["true ? (env.ACTIVE | boolean) : env.INACTIVE", "ACTIVE"],
  ["eq(default(env.OPTIONAL, '0'), env.NEEDED)", "NEEDED"],
])("identifies the missing environment read in %s", (source, name) => {
  const error = evaluateExpressionFailure(`{{ ${source} }}`, { env: {} });
  expect(error).toMatchObject({ _tag: "LandofileExpressionEvalError", missingValue: `env.${name}` });
  expect(error.message).toContain(`env.${name}`);
  expect(error.remediation).toContain(`default(env.${name}, '0')`);
});

test.each(["vars.settings[vars.key].user", "get(vars.settings, vars.key)"])(
  "keeps evaluated member names out of missing-value diagnostics: %s",
  (source) => {
    const key = "private-key-canary";
    const error = evaluateExpressionFailure(`{{ ${source} }}`, {
      vars: { key, settings: { [key]: undefined } },
    });
    expect(error).toMatchObject({ _tag: "LandofileExpressionEvalError", missingValue: null });
    expect(error.message).not.toContain(key);
    expect(error.remediation).not.toContain(key);
    expect(error.remediation).not.toContain("sandboxed evaluator");
  },
);

test("names the missing input chosen by a conditional before a further member access", () => {
  const error = evaluateExpressionFailure("{{ (vars.primary ? flags.first : flags.second).name }}", {
    vars: { primary: false },
    flags: {},
  });
  expect(error).toMatchObject({ missingValue: "flags.second", missingInput: "flags.second" });
});

test("names an unavailable credential path without suggesting a fallback", () => {
  const error = evaluateTemplateFailure("user={{ services.db.creds.user }}", { services: {} });
  expect(error).toMatchObject({
    _tag: "LandofileExpressionEvalError",
    missingValue: "services.db.creds.user",
  });
  expect(error.message).toContain("services.db.creds.user");
  expect(error.remediation).not.toContain("default(");
});

test("asks for the environment variable without making up a credential", () => {
  const result = evaluateTemplateEither(
    parseTemplate("{{ env.DB_PASSWORD }}"),
    { env: {} },
    {
      filePath,
      path: ["services", "db", "creds", "password"],
    },
  );
  if (Result.isSuccess(result)) throw new Error("expected a missing credential");
  expect(result.failure).toMatchObject({
    _tag: "LandofileExpressionEvalError",
    missingValue: "env.DB_PASSWORD",
  });
  expect(result.failure.remediation).toContain("DB_PASSWORD");
  expect(result.failure.remediation).not.toContain("default(");
});

describe("evaluateExpression happy paths", () => {
  test("interpolates numbers as decimal text", () => {
    expect(
      evaluateTemplateValue(
        "n={{ 0.0000001 }}; big={{ 1000000000000000000000 }}; zero={{ -0 }}; half={{ 1.5 }}",
      ),
    ).toBe("n=0.0000001; big=1000000000000000000000; zero=0; half=1.5");
  });
  test("renders numeric URL query values as decimal text", () => {
    expect(
      evaluateExpressionValue("{{ url.build(options.url) }}", {
        options: { url: { protocol: "https", hostname: "example.test", query: { ratio: 1e-7, big: 1e21 } } },
      }),
    ).toBe("https://example.test?ratio=0.0000001&big=1000000000000000000000");
  });
  for (const [helper, cases] of [
    [
      "number",
      [
        [8080, 8080],
        [-1.5, -1.5],
        [" 8080 ", 8080],
        ["-1.5", -1.5],
        ["2e3", 2000],
        ["", null],
        [" ", null],
        ["0x1F", null],
        ["Infinity", null],
        ["NaN", null],
        ["1_000", null],
        ["1e999", null],
        [true, null],
        [false, null],
        [null, null],
        [[], null],
        [{}, null],
        [Number.POSITIVE_INFINITY, null],
        [Number.NaN, null],
      ],
    ],
    [
      "boolean",
      [
        [true, true],
        [false, false],
        [1, true],
        [0, false],
        [2, null],
        [-1, null],
        [" TRUE ", true],
        ["Yes", true],
        ["on", true],
        ["1", true],
        [" FALSE ", false],
        ["No", false],
        ["off", false],
        ["0", false],
        ["", null],
        [" ", null],
        ["maybe", null],
        [null, null],
        [[], null],
        [{}, null],
      ],
    ],
  ] as const) {
    for (const [input, expected] of cases) {
      for (const source of [`{{ ${helper}(vars.input) }}`, `{{ vars.input | ${helper} }}`]) {
        test(`${source} converts ${JSON.stringify(input)} to ${expected}`, () => {
          // Given / When / Then
          expect(evaluateExpressionValue(source, { vars: { input } })).toBe(expected);
        });
      }
    }
    test.each([`{{ ${helper}() }}`, `{{ ${helper}(1, 2) }}`, `{{ ${helper}(env.MISSING) }}`])(
      "rejects converter misuse: %s",
      (source) => {
        // Given / When / Then
        expect(evaluateExpressionFailure(source, { env: {} })._tag).toBe("LandofileExpressionEvalError");
      },
    );
  }
  test("uses default for an unset env read", () => {
    expect(evaluateExpressionValue('{{ default(env.NOT_SET, "fallback") }}', { env: {} })).toBe("fallback");
  });

  test("keeps a set env value before default", () => {
    expect(
      evaluateExpressionValue('{{ default(env.APP_ENV, "fallback") }}', { env: { APP_ENV: "local" } }),
    ).toBe("local");
  });

  test("does not evaluate default fallback when the value is set", () => {
    expect(
      evaluateExpressionValue("{{ default(env.APP_ENV, required(env.NOT_SET)) }}", {
        env: { APP_ENV: "local" },
      }),
    ).toBe("local");
  });

  test("evaluates default fallback when the value is missing", () => {
    expect(evaluateExpressionValue('{{ default(env.NOT_SET, "fallback") }}', { env: {} })).toBe("fallback");
  });

  test("short-circuits false and expressions", () => {
    expect(evaluateExpressionValue("{{ false && required(env.NOT_SET) }}", { env: {} })).toBe(false);
  });

  test("evaluates true and expression right operands", () => {
    expect(evaluateExpressionFailure("{{ true && required(env.NOT_SET) }}", { env: {} })._tag).toBe(
      "LandofileExpressionEvalError",
    );
  });

  test("short-circuits true or expressions", () => {
    expect(
      evaluateExpressionValue("{{ env.APP_ENV || required(env.NOT_SET) }}", {
        env: { APP_ENV: "local" },
      }),
    ).toBe("local");
  });

  test("evaluates false or expression right operands", () => {
    expect(evaluateExpressionFailure("{{ false || required(env.NOT_SET) }}", { env: {} })._tag).toBe(
      "LandofileExpressionEvalError",
    );
  });

  test("resolves secret references from the expression context", () => {
    expect(evaluateTemplateValue("${secret:API_KEY}", { secrets: { API_KEY: "s3cr3t" } })).toBe("s3cr3t");
  });

  test("reads app scope values", () => {
    expect(evaluateExpressionValue("{{ app.name }}", { app: { name: "demo" } })).toBe("demo");
  });

  test.each([
    ["event", "{{ event.name }}", { event: { name: "post-init" } }, "post-init"],
    ["item", "{{ item.name }}", { item: { name: "appserver" } }, "appserver"],
    ["key", "{{ key }}", { key: "web" }, "web"],
  ] as const)("reads the %s invocation scope", (_scope, source, context, expected) => {
    // Given / When / Then
    expect(evaluateExpressionValue(source, context)).toBe(expected);
  });

  test("gets a collection member", () => {
    expect(
      evaluateExpressionValue('{{ get(vars.config, "port") }}', { vars: { config: { port: 80 } } }),
    ).toBe(80);
  });

  test("gets nested values by dotted path", () => {
    expect(
      evaluateExpressionValue('{{ get(vars.config, "config.platform.php", "8.3") }}', {
        vars: { config: { config: { platform: { php: "8.4" } } } },
      }),
    ).toBe("8.4");
  });

  test("gets fallback values for missing dotted path segments", () => {
    expect(
      evaluateExpressionValue('{{ get(vars.config, "config.platform.php", "8.3") }}', {
        vars: { config: { config: {} } },
      }),
    ).toBe("8.3");
  });

  test("gets null for missing paths without a fallback", () => {
    expect(
      evaluateExpressionValue('{{ get(vars.config, "missing.path") }}', { vars: { config: {} } }),
    ).toBeNull();
  });

  test("gets bracket-escaped keys with dots", () => {
    expect(
      evaluateExpressionValue(`{{ get(vars.pkg, 'exports["./index.js"]') }}`, {
        vars: { pkg: { exports: { "./index.js": "./dist/index.js" } } },
      }),
    ).toBe("./dist/index.js");
  });

  test("gets values by array path", () => {
    expect(
      evaluateExpressionValue('{{ get(vars.config, ["a", "b", "c"]) }}', {
        vars: { config: { a: { b: { c: 42 } } } },
      }),
    ).toBe(42);
  });

  test("reads regex capture groups through get", () => {
    expect(evaluateExpressionValue('{{ regexMatch("php 8.3", "^php (.+)$", "m") | get(1) }}')).toBe("8.3");
  });

  test("applies string helpers", () => {
    expect(evaluateExpressionValue('{{ upper(trim(" hi ")) }}')).toBe("HI");
  });

  test("replaces every string occurrence", () => {
    expect(evaluateExpressionValue('{{ replace("a-b-c", "-", "_") }}')).toBe("a_b_c");
  });

  test("evaluates comparator calls and ternaries", () => {
    expect(
      evaluateExpressionValue('{{ app.replicas >= 2 ? "many" : "one" }}', { app: { replicas: 3 } }),
    ).toBe("many");
  });

  test("preserves whole-template numbers", () => {
    expect(evaluateTemplateValue("{{ 42 }}")).toBe(42);
  });

  test("preserves whole-template booleans", () => {
    expect(evaluateTemplateValue("{{ true }}")).toBe(true);
  });

  test("preserves whole-template arrays", () => {
    expect(evaluateTemplateValue("{{ [1, 2] }}")).toEqual([1, 2]);
  });

  test("preserves whole-template objects", () => {
    expect(evaluateTemplateValue("{{ { answer: 42 } }}")).toEqual({ answer: 42 });
  });

  test("renders mixed templates as strings", () => {
    expect(evaluateTemplateValue("answer={{ 42 }}")).toBe("answer=42");
  });

  test("expands plain shell parameters from context.env", () => {
    expect(evaluateTemplateValue("$APP_ENV", { env: { APP_ENV: "local" } })).toBe("local");
  });

  test("renders unset plain shell parameters as empty strings", () => {
    expect(evaluateTemplateValue("$NOT_SET", { env: {} })).toBe("");
  });

  test("uses default-empty shell words for empty values", () => {
    expect(evaluateTemplateValue("${EMPTY:-fallback}", { env: { EMPTY: "" } })).toBe("fallback");
  });

  test("keeps set-but-empty values for default-unset shell words", () => {
    expect(evaluateTemplateValue("${EMPTY-fallback}", { env: { EMPTY: "" } })).toBe("");
  });

  test("uses alt shell words for set non-empty values", () => {
    expect(evaluateTemplateValue("${APP_ENV:+alt}", { env: { APP_ENV: "local" } })).toBe("alt");
  });

  test("renders alt shell words as empty for unset values", () => {
    expect(evaluateTemplateValue("${NOT_SET:+alt}", { env: {} })).toBe("");
  });

  test("evaluates member access on a call result", () => {
    expect(evaluateExpressionValue(`{{ (fromJson('{"a":1}')).a }}`)).toBe(1);
  });
});

describe("evaluateExpression forbidden helpers", () => {
  test("uses an explicit helper override before the sandbox prohibition", () => {
    // Given
    const expression = interpolationExpression('{{ load("./corp.pem") }}');

    // When
    const result = evaluateExpressionEither(
      expression,
      {},
      {
        filePath,
        helperOverrides: {
          load: (args) => ({ path: args[0], content: "certificate" }),
        },
      },
    );

    // Then
    expect(result).toEqual(Result.succeed({ path: "./corp.pem", content: "certificate" }));
  });

  for (const [helper, source] of [
    ["load", '{{ load("./x.json") }}'],
    ["import", '{{ import("./x.ts") }}'],
    ["which", '{{ which("docker") }}'],
    ["glob", '{{ glob("*.yml") }}'],
    ["fs.exists", '{{ fs.exists("./.lando.yml") }}'],
  ] as const) {
    test(`rejects ${helper}`, () => {
      const error = evaluateExpressionFailure(source);

      expect(error._tag).toBe("LandofileExpressionForbiddenError");
      if (error._tag === "LandofileExpressionForbiddenError") {
        expect(error.helper).toBe(helper);
      }
    });
  }
});

describe("evaluateExpression eval errors", () => {
  test("rejects unknown helpers", () => {
    expect(evaluateExpressionFailure("{{ nope() }}")._tag).toBe("LandofileExpressionEvalError");
  });

  for (const helper of [
    "yaml",
    "fromYaml",
    "fromToml",
    "json5",
    "fromJson5",
    "jsonc",
    "fromJsonc",
    "jsonl",
    "fromJsonl",
  ] as const) {
    test(`rejects unsupported ${helper} decoder`, () => {
      const error = evaluateExpressionFailure(`{{ ${helper}("x") }}`);

      expect(error._tag).toBe("LandofileExpressionEvalError");
      expect(error.message).toContain("not supported");
    });
  }

  test("rejects missing required helper values", () => {
    expect(evaluateExpressionFailure("{{ required(env.NOT_SET) }}", { env: {} })._tag).toBe(
      "LandofileExpressionEvalError",
    );
  });

  test("uses required helper custom messages", () => {
    const error = evaluateExpressionFailure('{{ required(env.NOT_SET, "APP_ENV is required") }}', {
      env: {},
    });

    expect(error._tag).toBe("LandofileExpressionEvalError");
    expect(error.message).toContain("APP_ENV is required");
  });

  test("evaluates default fallback expressions when the value is missing", () => {
    expect(
      evaluateExpressionFailure("{{ default(env.NOT_SET, required(env.MISSING)) }}", { env: {} })._tag,
    ).toBe("LandofileExpressionEvalError");
  });

  test("rejects missing required shell parameters", () => {
    expect(evaluateTemplateFailure("${NOT_SET:?required}", { env: {} })._tag).toBe(
      "LandofileExpressionEvalError",
    );
  });

  test("blocks proto-pollution traversal", () => {
    expect(evaluateExpressionFailure("{{ env.__proto__ }}", { env: {} })._tag).toBe(
      "LandofileExpressionEvalError",
    );
  });

  for (const key of ["__proto__", "prototype", "constructor"] as const) {
    test(`blocks unsafe object literal key ${key}`, () => {
      expect(evaluateExpressionFailure(`{{ { "${key}": { polluted: true } } }}`)._tag).toBe(
        "LandofileExpressionEvalError",
      );
    });
  }

  test("blocks constructor keys even when present in context", () => {
    expect(evaluateExpressionFailure("{{ env.constructor }}", { env: { constructor: "owned" } })._tag).toBe(
      "LandofileExpressionEvalError",
    );
  });

  test("does not leak secret values through errors", () => {
    const secret = "super-secret-value";
    const error = evaluateExpressionFailure("{{ nope(secrets.TOKEN) }}", { secrets: { TOKEN: secret } });

    expect(JSON.stringify(error)).not.toContain(secret);
    expect(String(error)).not.toContain(secret);
  });
});

test.each(["secrets.TOKEN", "upper(secrets.TOKEN)", "vars.message"])(
  "keeps computed required diagnostics private for %s",
  (message) => {
    const marker = "INERT-MARKER";
    const failure = evaluateExpressionFailure(`{{ required(env.MISSING, ${message}) }}`, {
      env: {},
      secrets: { TOKEN: marker },
      vars: { message: marker },
    });
    expect(failure._tag).toBe("LandofileExpressionEvalError");
    expect(JSON.stringify(failure)).not.toContain(marker);
    expect(String(failure)).not.toContain(marker);
    expect(failure.message).toContain("env.MISSING");
  },
);

test.each(["map", "filter"])("keeps computed %s helper names out of required errors", (helper) => {
  for (const marker of ["INERT-MARKER", "fs.INERT-MARKER"]) {
    const failure = evaluateExpressionFailure(`{{ required(env.MISSING, ${helper}([1], secrets.TOKEN)) }}`, {
      env: {},
      secrets: { TOKEN: marker },
    });
    expect(failure.message).toContain("<computed>");
    expect(JSON.stringify(failure)).not.toContain(marker);
    expect(String(failure)).not.toContain(marker);
  }
  const literal = evaluateExpressionFailure(`{{ ${helper}([1], "missingHelper") }}`);
  expect(literal.message).toContain("missingHelper");
});
