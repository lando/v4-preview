import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceName } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Option } from "effect";
import { lintLandofile } from "../src/lint.ts";
import { loadLandofileFile, loadLandofileLayers } from "../src/service.ts";

const withApp = async <A>(files: Readonly<Record<string, string>>, run: (appRoot: string) => Promise<A>) => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-recipe-expression-"));
  try {
    for (const [name, content] of Object.entries(files)) await writeFile(join(appRoot, name), content);
    return await run(appRoot);
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
};

const failureValue = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (!Exit.isFailure(exit)) throw new TypeError("Expected failure");
  const failure = Cause.findErrorOption(exit.cause);
  return Option.getOrThrow(failure);
};
const failureMessage = (exit: Exit.Exit<unknown, unknown>): string => {
  const failure = failureValue(exit);
  if (!(failure instanceof Error)) throw new TypeError("Expected error");
  return failure.message;
};

const load = (appRoot: string) =>
  loadLandofileLayers(appRoot, join(appRoot, ".lando.yml")).pipe(Effect.map((compiled) => compiled.document));

const withEnv = async <A>(entries: Readonly<Record<string, string | undefined>>, run: () => Promise<A>) => {
  const previous = Object.fromEntries(Object.keys(entries).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const provenance = (options: string) =>
  [
    "recipe:",
    '  id: "lamp"',
    '  version: "0.1.0"',
    "  producer:",
    '    sourceKind: "bundled"',
    '    packageName: "@lando/recipe-lamp"',
    '    recipeId: "lamp"',
    '    manifestVersion: "0.1.0"',
    `    contentDigest: "sha256:${"0".repeat(64)}"`,
    "  options:",
    options,
  ].join("\n");

describe("recipe option expressions in a loaded Landofile", () => {
  test.each([
    'environment:\n      FOO: "{{ env.LANDO_QA_LITERAL }}"',
    'environment: "{{ { FOO: env.LANDO_QA_LITERAL } }}"',
  ])("preserves load-produced literal text when decoding %s", async (field) => {
    // Given
    await withEnv({ LANDO_QA_LITERAL: " {{ app.name }} ${VALUE}" }, () =>
      withApp(
        {
          ".lando.yml": `name: literal\nservices:\n  web:\n    type: node:22\n    ${field}\n`,
        },
        async (root) => {
          // When
          const loaded = await Effect.runPromise(load(root));
          // Then
          expect(loaded.services?.[ServiceName.make("web")]?.environment?.FOO).toBe(
            " {{ app.name }} ${VALUE}",
          );
        },
      ),
    );
  });

  test("preserves literal strings inside load-produced objects and arrays", async () => {
    // Given
    await withEnv({ LANDO_QA_LITERAL: "{{ app.name }}", LANDO_QA_SHELL: "${VALUE}" }, () =>
      withApp(
        {
          ".lando.yml":
            'name: literal\nx-produced: "{{ { nested: { values: [env.LANDO_QA_LITERAL, env.LANDO_QA_SHELL] } } }}"\n',
        },
        async (root) => {
          // When
          const loaded = await Effect.runPromise(load(root));
          // Then
          expect(loaded["x-produced"]).toEqual({ nested: { values: ["{{ app.name }}", "${VALUE}"] } });
        },
      ),
    );
  });

  test.each([".lando.yml", ".lando.local.yml"])(
    "reports a preparation failure in %s before compiling dependent lower layers",
    async (brokenFile) => {
      // Given
      await withApp(
        {
          ".lando.yml": "name: typed\n",
          ".lando.base.yml": 'services:\n  web:\n    init: "{{ recipe.flag }}"\n',
          [brokenFile]: "mounts:\n  - {a: 1\n",
        },
        async (root) => {
          // When
          const error = await Effect.runPromise(load(root).pipe(Effect.flip));
          // Then
          expect(error).toMatchObject({
            _tag: "LandofileParseError",
            filePath: join(root, brokenFile),
          });
        },
      );
    },
  );

  test.each([
    { options: "    flag: false", field: 'init: "{{ recipe.flag }}"', expected: { init: false } },
    {
      options: "    args:\n      - node\n      - server.js",
      field: 'entrypoint: "{{ recipe.args }}"',
      expected: { entrypoint: ["node", "server.js"] },
    },
    {
      options: "    mode: development",
      field: 'environment: "{{ { NODE_ENV: recipe.mode } }}"',
      expected: { environment: { NODE_ENV: "development" } },
    },
    {
      options: "    retries: 4",
      field: 'healthcheck:\n      retries: "{{ recipe.retries }}"',
      expected: { healthcheck: { retries: 4 } },
    },
    {
      options: "    flag: false",
      field: 'bucket: "flag={{ recipe.flag }}"',
      expected: { bucket: "flag=false" },
    },
  ])("preserves the concrete result before decoding $field", async ({ options, field, expected }) => {
    // Given
    await withApp(
      {
        ".lando.yml": `name: typed\n${provenance(options)}\nservices:\n  web:\n    type: node:22\n    ${field}\n`,
      },
      async (root) => {
        // When
        const result = await Effect.runPromise(load(root));
        // Then
        expect(result.services?.[ServiceName.make("web")]).toMatchObject(expected);
      },
    );
  });

  test("materializes a numeric router field in a single explicit file", async () => {
    // Given
    await withApp(
      {
        ".lando.yml": `name: typed\n${provenance("    port: 8088")}\nrouter:\n  httpPort: "{{ recipe.port }}"\n`,
      },
      async (root) => {
        // When
        const result = await Effect.runPromise(loadLandofileFile(join(root, ".lando.yml")));
        // Then
        expect(result.document.router?.httpPort).toBe(8088);
      },
    );
  });

  test.each(["!override false", "!reset"])(
    "reads higher-layer recipe option %s with merge semantics",
    async (directive) => {
      // Given
      await withApp(
        {
          ".lando.yml": `name: typed\n${provenance("    flag: true")}\nservices:\n  web:\n    init: "{{ default(recipe.flag, false) }}"\n`,
          ".lando.local.yml": provenance(`    flag: ${directive}`),
        },
        async (root) => {
          // When
          const result = await Effect.runPromise(load(root));
          // Then
          expect(result.services?.[ServiceName.make("web")]?.init).toBe(false);
        },
      );
    },
  );

  test("materializes an override payload at the authored path", async () => {
    // Given
    await withApp(
      {
        ".lando.yml": `name: typed\n${provenance("    flag: false")}\nservices:\n  web:\n    init: !override "{{ recipe.flag }}"\n`,
      },
      async (root) => {
        // When
        const result = await Effect.runPromise(load(root));
        // Then
        expect(result.services?.[ServiceName.make("web")]?.init).toBe(false);
      },
    );
  });

  test.each([
    ['init: "{{ recipe.value }}"', "    value: wrong", undefined],
    ['init: "{{ app.name }}"', "    value: false", "plan-time scopes"],
    ['init: !override "{{ env.LANDO_TYPED_MISSING }}"', "    value: false", undefined],
  ])("attributes invalid or unresolved %s to the authoring layer", async (field, options, suggestion) => {
    // Given
    await withApp(
      {
        ".lando.yml": `name: typed\n${provenance(options)}\n`,
        ".lando.base.yml": `services:\n  web:\n    ${field}\n`,
      },
      async (root) => {
        // When
        const result = await Effect.runPromise(load(root).pipe(Effect.result));
        // Then
        expect(result._tag).toBe("Failure");
        if (field.includes("LANDO_TYPED_MISSING")) {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "ConfigExpressionError",
              filePath: join(root, ".lando.base.yml"),
              path: ["services", "web", "init"],
              expression: "{{ env.LANDO_TYPED_MISSING }}",
            },
          });
          return;
        }
        if (result._tag !== "Failure" || result.failure._tag !== "LandofileValidationError")
          throw new Error("Expected validation failure");
        expect(result.failure.file).toBe(join(root, ".lando.base.yml"));
        expect(result.failure.issues).toContainEqual(
          expect.objectContaining({ path: ["services", "web", "init"] }),
        );
        if (suggestion !== undefined) expect(result.failure.issues[0]?.suggestion).toContain(suggestion);
      },
    );
  });

  test.each([
    ["init", "{{ env.LANDO_TYPED_DATA }}", "Expected true, false"],
    ["init", "{{ load('./generated.json') }}", "Expected true, false"],
    ["profiles", "{{ env.LANDO_TYPED_DATA }}", "Expected array"],
  ] as const)(
    "reports the type of %s returned by %s without interpreting it again",
    async (field, expression, expected) => {
      const data = "{{ app.name }}";
      await withEnv({ LANDO_TYPED_DATA: data }, () =>
        withApp(
          {
            ".lando.yml": "name: typed\n",
            ".lando.base.yml": `services:\n  web:\n    image: alpine\n    ${field}: "${expression}"\n`,
            "generated.json": JSON.stringify(data),
          },
          async (cwd) => {
            const failure = await Effect.runPromise(load(cwd).pipe(Effect.flip));
            if (failure._tag !== "LandofileValidationError") throw failure;
            const lint = await Effect.runPromise(lintLandofile({ cwd }));
            for (const issues of [failure.issues, lint.violations]) {
              expect(issues).toMatchObject([
                {
                  path: ["services", "web", field],
                  message: expect.stringContaining(expected),
                  source: { file: join(cwd, ".lando.base.yml"), layer: "base" },
                  line: 4,
                },
              ]);
              expect(issues[0]?.suggestion).toBeUndefined();
            }
          },
        ),
      );
    },
  );

  test("materializes a whole recipe option reference from merged provenance", async () => {
    await withApp(
      {
        ".lando.yml": [
          "name: recipeapp",
          provenance(['    php: "8.3"', '    webroot: "/app"'].join("\n")),
          "services:",
          "  appserver:",
          '    type: "php:{{ recipe.php }}"',
          '    webroot: "{{ recipe.webroot }}"',
          "",
        ].join("\n"),
      },
      async (appRoot) => {
        // When
        const landofile = await Effect.runPromise(load(appRoot));

        // Then
        const services = landofile.services as Record<string, Record<string, unknown>>;
        expect(services.appserver?.type).toBe("php:8.3");
        expect(services.appserver?.webroot).toBe("/app");
      },
    );
  });

  test("reads options merged across layers rather than one file", async () => {
    await withApp(
      {
        ".lando.yml": [
          "name: recipeapp",
          provenance(['    php: "8.3"'].join("\n")),
          "services:",
          "  appserver:",
          '    type: "php:{{ recipe.php }}"',
          "",
        ].join("\n"),
        ".lando.local.yml": [provenance('    php: "8.4"'), ""].join("\n"),
      },
      async (appRoot) => {
        // When
        const landofile = await Effect.runPromise(load(appRoot));

        // Then
        const services = landofile.services as Record<string, Record<string, unknown>>;
        expect(services.appserver?.type).toBe("php:8.4");
      },
    );
  });

  test("leaves an app/proxy route hostname for the planner", async () => {
    await withApp(
      {
        ".lando.yml": [
          "name: recipeapp",
          provenance('    php: "8.3"'),
          "services:",
          "  appserver:",
          '    type: "php:{{ recipe.php }}"',
          "    routes:",
          '      - hostname: "{{ app.name }}.{{ router.defaultDomain }}"',
          "        scheme: both",
          "",
        ].join("\n"),
      },
      async (appRoot) => {
        // When
        const landofile = await Effect.runPromise(load(appRoot));

        // Then
        const services = landofile.services as Record<string, Record<string, unknown>>;
        const routes = services.appserver?.routes as ReadonlyArray<Record<string, unknown>>;
        expect(services.appserver?.type).toBe("php:8.3");
        expect(routes[0]?.hostname).toBe("{{ app.name }}.{{ router.defaultDomain }}");
      },
    );
  });

  test("fails closed when a referenced option is absent", async () => {
    await withApp(
      {
        ".lando.yml": [
          "name: recipeapp",
          provenance('    php: "8.3"'),
          "services:",
          "  appserver:",
          '    type: "php:{{ recipe.missing }}"',
          "",
        ].join("\n"),
      },
      async (appRoot) => {
        // When
        const exit = await Effect.runPromiseExit(load(appRoot));

        // Then
        expect(Exit.isFailure(exit)).toBe(true);
        expect(failureValue(exit)).toMatchObject({
          _tag: "ConfigExpressionError",
          path: ["services", "appserver", "type"],
          filePath: join(appRoot, ".lando.yml"),
          expression: "php:{{ recipe.missing }}",
        });
      },
    );
  });

  test("fails closed when the Landofile has no recipe provenance", async () => {
    await withApp(
      {
        ".lando.yml": [
          "name: recipeapp",
          'lando: "^4"',
          "services:",
          "  appserver:",
          '    type: "php:{{ recipe.php }}"',
          "",
        ].join("\n"),
      },
      async (appRoot) => {
        // When
        const exit = await Effect.runPromiseExit(load(appRoot));

        // Then
        expect(Exit.isFailure(exit)).toBe(true);
        expect(failureValue(exit)).toMatchObject({
          _tag: "ConfigExpressionError",
          path: ["services", "appserver", "type"],
          filePath: join(appRoot, ".lando.yml"),
        });
        expect(failureMessage(exit)).toContain("records no recipe options");
      },
    );
  });

  test("does not rewrite expressions inside recipe provenance", async () => {
    await withEnv({ LANDO_SHOULD_STAY: "secret" }, async () => {
      await withApp(
        {
          ".lando.yml": [
            "name: recipeapp",
            provenance(['    php: "8.3"', '    note: "{{ env.LANDO_SHOULD_STAY }}"'].join("\n")),
            "services:",
            "  appserver:",
            '    type: "php:{{ recipe.php }}"',
            "",
          ].join("\n"),
        },
        async (appRoot) => {
          // When
          const landofile = await Effect.runPromise(load(appRoot));

          // Then
          const services = landofile.services as Record<string, Record<string, unknown>>;
          const recipe = landofile.recipe as { readonly options?: Record<string, unknown> };
          expect(services.appserver?.type).toBe("php:8.3");
          expect(recipe.options?.note).toBe("{{ env.LANDO_SHOULD_STAY }}");
        },
      );
    });
  });
});

describe("env expressions in a loaded Landofile", () => {
  test("resolves a helper call over the host environment", async () => {
    await withEnv({ LANDO_NODE_VERSION: "22" }, async () => {
      await withApp(
        {
          ".lando.yml": [
            "name: envapp",
            "services:",
            "  web:",
            "    image: \"node:{{ default(env.LANDO_NODE_VERSION, 'lts') }}\"",
            "",
          ].join("\n"),
        },
        async (appRoot) => {
          // When
          const landofile = await Effect.runPromise(load(appRoot));

          // Then
          const services = landofile.services as Record<string, Record<string, unknown>>;
          expect(services.web?.image).toBe("node:22");
        },
      );
    });
  });

  test("falls back to the declared default when the variable is unset", async () => {
    await withEnv({ LANDO_NODE_VERSION: undefined, NODE_ENV: undefined }, async () => {
      await withApp(
        {
          ".lando.yml": [
            "name: envapp",
            "services:",
            "  web:",
            "    image: \"node:{{ default(env.LANDO_NODE_VERSION, 'lts') }}\"",
            "    environment:",
            "      NODE_ENV: \"{{ default(env.NODE_ENV, 'development') }}\"",
            "",
          ].join("\n"),
        },
        async (appRoot) => {
          // When
          const landofile = await Effect.runPromise(load(appRoot));

          // Then
          const services = landofile.services as Record<string, Record<string, unknown>>;
          const environment = services.web?.environment as Record<string, unknown>;
          expect(services.web?.image).toBe("node:lts");
          expect(environment?.NODE_ENV).toBe("development");
        },
      );
    });
  });

  test("fails closed when a bare variable reference is unset", async () => {
    await withEnv({ LANDO_MISSING_FIXTURE: undefined }, async () => {
      await withApp(
        {
          ".lando.yml": [
            "name: envapp",
            "services:",
            "  web:",
            '    image: "node:{{ env.LANDO_MISSING_FIXTURE }}"',
            "",
          ].join("\n"),
        },
        async (appRoot) => {
          // When
          const exit = await Effect.runPromiseExit(load(appRoot));

          // Then
          expect(Exit.isFailure(exit)).toBe(true);
          expect(failureValue(exit)).toMatchObject({
            _tag: "ConfigExpressionError",
            path: ["services", "web", "image"],
            filePath: join(appRoot, ".lando.yml"),
            expression: "node:{{ env.LANDO_MISSING_FIXTURE }}",
          });
        },
      );
    });
  });

  test("fails closed when a pure helper exceeds the load-time budget", async () => {
    await withApp(
      {
        ".lando.yml": ["name: envapp", "services:", "  web:", '    image: "{{ range(0, 50000) }}"', ""].join(
          "\n",
        ),
      },
      async (appRoot) => {
        // When
        const exit = await Effect.runPromiseExit(load(appRoot));

        // Then
        expect(Exit.isFailure(exit)).toBe(true);
        expect(failureValue(exit)).toMatchObject({
          _tag: "ConfigExpressionError",
          path: ["services", "web", "image"],
          filePath: join(appRoot, ".lando.yml"),
          expression: "{{ range(0, 50000) }}",
        });
        expect(failureMessage(exit)).toContain("maxCollectionSize");
      },
    );
  });
});

describe("mixed recipe and env expressions in one Landofile", () => {
  test("resolves both scopes and leaves planner-owned sites alone", async () => {
    await withEnv({ LANDO_NODE_VERSION: "20" }, async () => {
      await withApp(
        {
          ".lando.yml": [
            "name: recipeapp",
            provenance(['    node: "22"', '    framework: "express"'].join("\n")),
            "services:",
            "  web:",
            "    image: \"node:{{ default(env.LANDO_NODE_VERSION, 'lts') }}\"",
            "    environment:",
            '      API_FRAMEWORK: "{{ recipe.framework }}"',
            "    routes:",
            '      - hostname: "{{ app.name }}.{{ router.defaultDomain }}"',
            "        scheme: both",
            "",
          ].join("\n"),
        },
        async (appRoot) => {
          // When
          const landofile = await Effect.runPromise(load(appRoot));

          // Then
          const services = landofile.services as Record<string, Record<string, unknown>>;
          const environment = services.web?.environment as Record<string, unknown>;
          const routes = services.web?.routes as ReadonlyArray<Record<string, unknown>>;
          expect(services.web?.image).toBe("node:20");
          expect(environment?.API_FRAMEWORK).toBe("express");
          expect(routes[0]?.hostname).toBe("{{ app.name }}.{{ router.defaultDomain }}");
        },
      );
    });
  });

  test("leaves a site that mixes a resolvable scope with a planner scope untouched", async () => {
    await withEnv({ LANDO_SUFFIX: "edge" }, async () => {
      await withApp(
        {
          ".lando.yml": [
            "name: recipeapp",
            provenance('    php: "8.3"'),
            "services:",
            "  appserver:",
            '    type: "php:{{ recipe.php }}"',
            "    routes:",
            "      - hostname: \"{{ app.name }}-{{ default(env.LANDO_SUFFIX, 'main') }}.{{ router.defaultDomain }}\"",
            "        scheme: both",
            "",
          ].join("\n"),
        },
        async (appRoot) => {
          // When
          const landofile = await Effect.runPromise(load(appRoot));

          // Then
          const services = landofile.services as Record<string, Record<string, unknown>>;
          const routes = services.appserver?.routes as ReadonlyArray<Record<string, unknown>>;
          expect(services.appserver?.type).toBe("php:8.3");
          expect(routes[0]?.hostname).toBe(
            "{{ app.name }}-{{ default(env.LANDO_SUFFIX, 'main') }}.{{ router.defaultDomain }}",
          );
        },
      );
    });
  });
});

describe("shell parameter text alongside deferred-scope expressions", () => {
  const shellCommand = (major: string): string =>
    [
      "set -eu",
      "app_root=$(printenv LANDO_APP_ROOT 2>/dev/null || echo /app)",
      'printf "%s\\n" "$$" > "$app_root/pid"',
      `composer create-project 'drupal/recommended-project:^${major}' "$app_root"`,
      'echo "$1" "$2"',
    ].join("\n");

  const withTooling = (cmd: string, options: string) =>
    [
      "name: recipeapp",
      provenance(options),
      "services:",
      "  appserver:",
      '    type: "php:8.3"',
      "tooling:",
      "  scaffold:",
      "    service: appserver",
      `    cmd: ${JSON.stringify(cmd)}`,
      "",
    ].join("\n");

  test("resolves a recipe option inside a shell command and preserves every shell parameter", async () => {
    await withApp(
      { ".lando.yml": withTooling(shellCommand("{{ recipe.drupal }}"), '    drupal: "11"') },
      async (appRoot) => {
        // When
        const landofile = await Effect.runPromise(load(appRoot));

        // Then
        const tooling = landofile.tooling as Record<string, Record<string, unknown>>;
        expect(tooling.scaffold?.cmd).toBe(shellCommand("11"));
      },
    );
  });

  test("resolves recipe and env expressions in one shell command", async () => {
    await withEnv({ LANDO_SCAFFOLD_FLAVOR: "slim" }, async () => {
      const cmd = [
        'app_root="$PWD"',
        "install '{{ recipe.package }}' --flavor={{ default(env.LANDO_SCAFFOLD_FLAVOR, 'full') }}",
        'echo "$app_root"',
      ].join("\n");
      await withApp({ ".lando.yml": withTooling(cmd, '    package: "drupal/core"') }, async (appRoot) => {
        // When
        const landofile = await Effect.runPromise(load(appRoot));

        // Then
        const tooling = landofile.tooling as Record<string, Record<string, unknown>>;
        expect(tooling.scaffold?.cmd).toBe(
          ['app_root="$PWD"', "install 'drupal/core' --flavor=slim", 'echo "$app_root"'].join("\n"),
        );
      });
    });
  });

  test("fails closed when a shell command references an option the Landofile does not set", async () => {
    await withApp(
      { ".lando.yml": withTooling(shellCommand("{{ recipe.missing }}"), '    drupal: "11"') },
      async (appRoot) => {
        // When
        const exit = await Effect.runPromiseExit(load(appRoot));

        // Then
        expect(Exit.isFailure(exit)).toBe(true);
        expect(failureValue(exit)).toMatchObject({
          _tag: "ConfigExpressionError",
          path: ["tooling", "scaffold", "cmd"],
          filePath: join(appRoot, ".lando.yml"),
        });
      },
    );
  });

  test("leaves a shell command that also reads a planner-owned scope untouched", async () => {
    const cmd = ['curl "https://{{ app.name }}.{{ router.defaultDomain }}"', 'echo "$app_root"'].join("\n");
    await withApp({ ".lando.yml": withTooling(cmd, '    drupal: "11"') }, async (appRoot) => {
      // When
      const landofile = await Effect.runPromise(load(appRoot));

      // Then
      const tooling = landofile.tooling as Record<string, Record<string, unknown>>;
      expect(tooling.scaffold?.cmd).toBe(cmd);
    });
  });

  test("still rejects a shell command that reaches the host through a helper", async () => {
    const cmd = ['echo "$app_root"', "run {{ which('git') }}"].join("\n");
    await withApp({ ".lando.yml": withTooling(cmd, '    drupal: "11"') }, async (appRoot) => {
      // When
      const exit = await Effect.runPromiseExit(load(appRoot));

      // Then
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failureMessage(exit)).toContain('Expression helper "which" does not run at this field.');
    });
  });

  test("still rejects a shell command that reads a scope the loader does not own", async () => {
    const cmd = ['echo "$app_root"', "run {{ nope.value }}"].join("\n");
    await withApp({ ".lando.yml": withTooling(cmd, '    drupal: "11"') }, async (appRoot) => {
      // When
      const exit = await Effect.runPromiseExit(load(appRoot));

      // Then
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failureMessage(exit)).toContain('Expression references unknown scope "nope".');
    });
  });

  test("leaves a shell command that carries no expression byte-identical", async () => {
    const cmd = "echo $HOME and $$ and $(date)";
    await withApp({ ".lando.yml": withTooling(cmd, '    drupal: "11"') }, async (appRoot) => {
      // When
      const landofile = await Effect.runPromise(load(appRoot));

      // Then
      const tooling = landofile.tooling as Record<string, Record<string, unknown>>;
      expect(tooling.scaffold?.cmd).toBe(cmd);
    });
  });
});

describe("braced shell forms stay unsupported on the load path", () => {
  const landofile = (value: string, extra: ReadonlyArray<string> = []) =>
    [
      "name: recipeapp",
      provenance('    php: "8.3"'),
      "services:",
      "  appserver:",
      `    type: ${JSON.stringify(value)}`,
      ...extra,
      "",
    ].join("\n");

  test("rejects a parameter reference beside a resolvable expression", async () => {
    await withApp({ ".lando.yml": landofile("php:{{ recipe.php }}-${LANDO_FLAVOR}") }, async (appRoot) => {
      // When
      const exit = await Effect.runPromiseExit(load(appRoot));

      // Then
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failureMessage(exit)).toContain("`${LANDO_FLAVOR}` is shell syntax Lando does not expand.");
    });
  });

  test("rejects a parameter reference on a file whose raw scan is skipped", async () => {
    // Given a `load(` occurrence anywhere in the file skips the raw pre-parse scan.
    await withApp(
      {
        ".lando.yml": landofile("php:{{ recipe.php }}-${LANDO_FLAVOR}", [
          "    environment:",
          "      CA: \"{{ load('./ca.pem') }}\"",
        ]),
        "ca.pem": "pem",
      },
      async (appRoot) => {
        // When
        const exit = await Effect.runPromiseExit(load(appRoot));

        // Then
        expect(Exit.isFailure(exit)).toBe(true);
        expect(failureMessage(exit)).toContain("is shell syntax Lando does not expand");
      },
    );
  });

  test("rejects a secret reference beside a resolvable expression", async () => {
    await withApp({ ".lando.yml": landofile("php:{{ recipe.php }}-${secret:token}") }, async (appRoot) => {
      // When
      const exit = await Effect.runPromiseExit(load(appRoot));

      // Then
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failureMessage(exit)).toBe("Secret references are not supported at services.appserver.type.");
    });
  });

  test("resolves a recipe option beside an escaped $${ form on a file whose raw scan is skipped", async () => {
    // Given a `load(` occurrence anywhere in the file skips the raw pre-parse scan.
    await withApp(
      {
        ".lando.yml": landofile("php:{{ recipe.php }}-$${FLAVOR}", [
          "    environment:",
          "      CA: \"{{ load('./ca.pem') }}\"",
        ]),
        "ca.pem": "pem",
      },
      async (appRoot) => {
        // When
        const landofile = await Effect.runPromise(load(appRoot));

        // Then
        const services = landofile.services as Record<string, Record<string, unknown>>;
        expect(services.appserver?.type).toBe("php:8.3-${FLAVOR}");
      },
    );
  });
});
