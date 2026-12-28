import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { stripAnsi } from "@lando/renderer/console-layout";
import { encodeCommandResult } from "@lando/sdk/command-result";
import { Effect, Schema } from "effect";
import { appConfigExplainSpec } from "../../src/cli/command-specs/app-config.ts";

import {
  type AppConfigExplainResult,
  AppConfigExplainResultSchema,
  appConfigExplain,
  renderAppConfigExplainResult,
} from "../../src/cli/commands/app-config-explain.ts";
import { renderBuiltInHumanResult } from "../../src/cli/human-result-render.ts";
import type { RenderContext } from "../../src/cli/renderer-boundary.ts";
import { DEFAULT_PHP_VERSION } from "../../src/recipes/builtin/source-php.ts";
import { bundledRecipe } from "../_support/bundled-recipe.ts";

const { producer: lampProducer } = bundledRecipe("lamp");

const PRODUCER_YAML = (overrides: Partial<typeof lampProducer> = {}): string => {
  const producer = { ...lampProducer, ...overrides };
  return [
    "  producer:",
    `    contentDigest: ${producer.contentDigest}`,
    `    manifestVersion: ${producer.manifestVersion}`,
    `    packageName: "${producer.packageName}"`,
    `    recipeId: ${producer.recipeId}`,
    `    sourceKind: ${producer.sourceKind}`,
  ].join("\n");
};

interface LandofileParts {
  readonly php?: string;
  readonly appserverType?: string;
  readonly extra?: string;
  readonly serviceName?: string;
  readonly recipeBlock?: string;
}

/**
 * A Landofile shaped exactly like the one `lando init --recipe=lamp` writes:
 * object provenance plus `{{ recipe.<option> }}` sites at every option-derived
 * value. Producer coordinates come from the published snapshot so the fixture
 * cannot drift away from the shipped recipe.
 */
const landofile = (parts: LandofileParts = {}): string => {
  const service = parts.serviceName ?? "appserver";
  const recipeBlock =
    parts.recipeBlock ??
    [
      "recipe:",
      "  id: lamp",
      "  options:",
      '    composer: "2"',
      "    database: mariadb:11.4",
      "    name: explain-demo",
      `    php: "${parts.php ?? DEFAULT_PHP_VERSION}"`,
      "    webroot: .",
      PRODUCER_YAML(),
      `  version: ${lampProducer.manifestVersion}`,
    ].join("\n");
  return [
    "name: explain-demo",
    recipeBlock,
    "services:",
    `  ${service}:`,
    '    composer: "{{ recipe.composer }}"',
    "    depends_on:",
    "      - database",
    "    port: 80",
    `    type: "${parts.appserverType ?? "php:{{ recipe.php }}"}"`,
    '    webroot: "{{ recipe.webroot }}"',
    "  database:",
    '    type: "{{ recipe.database }}"',
    parts.extra ?? "",
    "variants:",
    '  - when: "{{ ne(recipe.composer, false) }}"',
    "    config:",
    "      tooling:",
    "        composer:",
    `          service: ${service}`,
    "          cmds: [composer]",
  ]
    .filter((line) => line.length > 0)
    .join("\n")
    .concat("\n");
};

const withApp = async <A>(
  content: string | undefined,
  run: (cwd: string) => Promise<A>,
  options: { readonly fileName?: string } = {},
): Promise<A> => {
  const cwd = mkdtempSync(join(tmpdir(), "lando-explain-"));
  try {
    if (content !== undefined) writeFileSync(join(cwd, options.fileName ?? ".lando.yml"), content);
    return await run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

const explain = (cwd: string): Promise<AppConfigExplainResult> =>
  Effect.runPromise(appConfigExplain({ cwd }));

const optionNamed = (result: AppConfigExplainResult, name: string) => {
  const option = result.options.find((entry) => entry.name === name);
  if (option === undefined) throw new Error(`no reported option "${name}"`);
  return option;
};

const blockedReason = (result: AppConfigExplainResult): string =>
  result.comparison.status === "blocked" ? result.comparison.reason : "matched";

describe("appConfigExplain", () => {
  it("matches a bundled recipe and reports every managed site", async () => {
    await withApp(landofile(), async (cwd) => {
      const result = await explain(cwd);
      expect(result.form).toBe("declarative");
      expect(result.comparison).toEqual({
        status: "matched",
        snapshotVersion: lampProducer.manifestVersion,
      });
      expect(result.recipe?.id).toBe("lamp");
      expect(result.recipe?.producer).toEqual(lampProducer);

      const php = optionNamed(result, "php");
      expect(php.value).toBe(DEFAULT_PHP_VERSION);
      expect(php.default).toBe(DEFAULT_PHP_VERSION);
      expect(php.status).toBe("accepted-by-value");
      expect(php.references.map((site) => site.path)).toEqual(["services.appserver.type"]);
      expect(php.takenOver).toEqual([]);

      expect(optionNamed(result, "webroot").references.map((site) => site.path)).toEqual([
        "services.appserver.webroot",
      ]);
      expect(optionNamed(result, "database").references.map((site) => site.path)).toEqual([
        "services.database.type",
      ]);
      expect(optionNamed(result, "composer").references.map((site) => site.path)).toEqual([
        "services.appserver.composer",
        "variants[0].when",
      ]);
      expect(result.options.every((option) => option.takenOver.length === 0)).toBe(true);
    });
  });

  it("labels a nondefault option value chosen-by-value", async () => {
    await withApp(landofile({ php: "8.2" }), async (cwd) => {
      const result = await explain(cwd);
      expect(optionNamed(result, "php").status).toBe("chosen-by-value");
      expect(optionNamed(result, "composer").status).toBe("accepted-by-value");
    });
  });

  it("reports an option with no published default as chosen-by-value", async () => {
    await withApp(landofile(), async (cwd) => {
      const name = optionNamed(await explain(cwd), "name");
      expect(name.default).toBeUndefined();
      expect(name.status).toBe("chosen-by-value");
    });
  });

  it("labels a literal replacement of a generated site taken over", async () => {
    await withApp(landofile({ appserverType: "php:8.3" }), async (cwd) => {
      const php = optionNamed(await explain(cwd), "php");
      expect(php.takenOver).toEqual([
        {
          path: "services.appserver.type",
          generatedExpression: "php:{{ recipe.php }}",
          currentValue: "php:8.3",
        },
      ]);
      expect(php.references).toEqual([]);
    });
  });

  it("masks what the file holds after comparing it, and prints the same text everywhere", async () => {
    // Given: secrets that hide or uncover the text around them once the value is JSON text.
    const taken = "export API_TOKEN=first-value\\nPASSWORD='second-value\\nlast-value";
    const recipeBlock = [
      "recipe:",
      "  id: lamp",
      "  options:",
      "    api_token: named-value",
      "    pin_password: 12345",
      "    max_tokens: 128000",
      '    composer: "2"',
      "    database: mariadb:11.4",
      "    name: explain-demo",
      `    php: "${DEFAULT_PHP_VERSION}"`,
      "    webroot: .",
      PRODUCER_YAML(),
      `  version: ${lampProducer.manifestVersion}`,
    ].join("\n");
    const content = landofile({
      appserverType: taken,
      recipeBlock,
      extra: "tooling:\n  seed:\n    service: appserver\n    cmd: echo named-value",
    }).replace(
      '    webroot: "{{ recipe.webroot }}"',
      "    webroot:\n      API_TOKEN: site-value\n      cmd: npm run seed\n      note: named-value\n      maxTokens: 128000\n      input_tokens: 4096",
    );
    await withApp(content, async (cwd) => {
      // When
      const service = makeRedactionService();
      await Effect.runPromise(service.registerValues(["128000"]));
      const value = await Effect.runPromise(
        appConfigExplain({ cwd }).pipe(Effect.provideService(RedactionService, service)),
      );
      const print = (ctx: RenderContext) =>
        Effect.runPromise(
          renderBuiltInHumanResult({
            value,
            resultSchema: AppConfigExplainResultSchema,
            render: (result, context) =>
              appConfigExplainSpec.render?.(result, { args: {}, flags: {} }, context),
            renderContext: ctx,
            hostEnv: {},
            redactionTokens: [],
          }).pipe(Effect.provideService(RedactionService, service)),
        );
      const redactor = await Effect.runPromise(service.forProfile("secrets"));
      const envelope = await Effect.runPromise(
        encodeCommandResult({
          command: "app:config:explain",
          resultSchema: AppConfigExplainResultSchema,
          outcome: { _tag: "success", value },
          redactor,
          warnings: [],
          format: "json",
        }),
      );
      // Then
      const { result } = JSON.parse(envelope) as { readonly result: AppConfigExplainResult };
      expect(result.comparison.status).toBe("matched");
      expect(optionNamed(result, "php").takenOver[0]?.currentValue).toBe(
        "export API_TOKEN=[redacted]\nPASSWORD=[redacted]",
      );
      expect(optionNamed(result, "webroot").takenOver[0]?.currentValue).toEqual({
        API_TOKEN: "[redacted]",
        cmd: "npm run seed",
        note: "[redacted]",
        maxTokens: "[redacted]",
        input_tokens: 4096,
      });
      expect(optionNamed(result, "max_tokens").value).toBe("[redacted]");
      expect(optionNamed(result, "api_token").value).toBe("[redacted]");
      expect(optionNamed(result, "pin_password").value).toBe("[redacted]");
      const base = { format: "text", columns: 400 } as const;
      for (const ctx of [
        { ...base, mode: "lando", isTTY: true, colorMode: "always" },
        { ...base, mode: "plain", isTTY: false, colorMode: "never" },
      ] satisfies ReadonlyArray<RenderContext>) {
        const write = await print(ctx);
        if (write?.channel !== "stdout") throw new Error("Expected text output.");
        const text = stripAnsi(String(write.text));
        expect(text).toContain(String.raw`now "export API_TOKEN=[redacted]\nPASSWORD=[redacted]"`);
        expect(text).toContain(
          'now {"API_TOKEN":"[redacted]","cmd":"npm run seed","note":"[redacted]","maxTokens":"[redacted]","input_tokens":4096}',
        );
        for (const secret of [
          "first-value",
          "second-value",
          "last-value",
          "site-value",
          "named-value",
          "12345",
        ])
          expect(text, secret).not.toContain(secret);
      }
    });
  });

  it("labels a composite site with a changed constant taken over even though it still references the option", async () => {
    await withApp(landofile({ appserverType: "php-fpm:{{ recipe.php }}" }), async (cwd) => {
      const result = await explain(cwd);
      const php = optionNamed(result, "php");
      expect(php.takenOver.map((site) => site.path)).toEqual(["services.appserver.type"]);
      // The reference is still a bounded current fact even though the site is taken over.
      expect(php.references.map((site) => site.path)).toEqual(["services.appserver.type"]);
    });
  });

  it("applies a service rename map before matching generated paths", async () => {
    const renamed = landofile({
      serviceName: "web",
      recipeBlock: [
        "recipe:",
        "  id: lamp",
        "  options:",
        '    composer: "2"',
        "    database: mariadb:11.4",
        "    name: explain-demo",
        '    php: "8.3"',
        "    webroot: .",
        PRODUCER_YAML(),
        "  services:",
        "    appserver: web",
        `  version: ${lampProducer.manifestVersion}`,
      ].join("\n"),
    });
    await withApp(renamed, async (cwd) => {
      const result = await explain(cwd);
      expect(result.comparison.status).toBe("matched");
      expect(result.services).toEqual([{ generated: "appserver", current: "web" }]);
      expect(optionNamed(result, "php").takenOver).toEqual([]);
      expect(optionNamed(result, "php").references.map((site) => site.path)).toEqual(["services.web.type"]);
    });
  });

  it("blocks a service map naming an unknown generated service", async () => {
    const bogus = landofile({
      recipeBlock: [
        "recipe:",
        "  id: lamp",
        "  options:",
        '    php: "8.3"',
        PRODUCER_YAML(),
        "  services:",
        "    nope: web",
        `  version: ${lampProducer.manifestVersion}`,
      ].join("\n"),
    });
    await withApp(bogus, async (cwd) => {
      const result = await explain(cwd);
      expect(blockedReason(result)).toBe("invalid-service-map");
      expect(optionNamed(result, "php").references.length).toBeGreaterThan(0);
    });
  });

  it("blocks a non-injective service map", async () => {
    const collide = landofile({
      recipeBlock: [
        "recipe:",
        "  id: lamp",
        "  options:",
        '    php: "8.3"',
        PRODUCER_YAML(),
        "  services:",
        "    appserver: web",
        "    database: web",
        `  version: ${lampProducer.manifestVersion}`,
      ].join("\n"),
    });
    await withApp(collide, async (cwd) => {
      const result = await explain(cwd);
      expect(blockedReason(result)).toBe("invalid-service-map");
      expect(result.recipe?.producer).toEqual(lampProducer);
      expect(optionNamed(result, "php").value).toBe("8.3");
    });
  });

  it("blocks a rename that collides with an implicit identity mapping", async () => {
    const collide = landofile({
      recipeBlock: [
        "recipe:",
        "  id: lamp",
        "  options:",
        '    php: "8.3"',
        PRODUCER_YAML(),
        "  services:",
        "    appserver: database",
        `  version: ${lampProducer.manifestVersion}`,
      ].join("\n"),
    });
    await withApp(collide, async (cwd) => {
      const result = await explain(cwd);
      expect(blockedReason(result)).toBe("invalid-service-map");
      expect(optionNamed(result, "php").value).toBe("8.3");
    });
  });

  it("blocks a Landofile with no recipe provenance", async () => {
    await withApp("name: plain\n", async (cwd) => {
      const result = await explain(cwd);
      expect(result.form).toBe("absent");
      expect(blockedReason(result)).toBe("no-recipe");
      expect(result.options).toEqual([]);
    });
  });

  it("blocks an unknown recipe id", async () => {
    const unknown = landofile({
      recipeBlock: [
        "recipe:",
        "  id: nonesuch",
        "  options:",
        '    php: "8.3"',
        PRODUCER_YAML({ recipeId: "nonesuch", packageName: "@lando/recipe-nonesuch" }),
        `  version: ${lampProducer.manifestVersion}`,
      ].join("\n"),
    });
    await withApp(unknown, async (cwd) => {
      const result = await explain(cwd);
      expect(blockedReason(result)).toBe("unknown-recipe");
      expect(optionNamed(result, "php").value).toBe("8.3");
      expect(optionNamed(result, "php").default).toBeUndefined();
    });
  });

  it("blocks provenance recorded against a different producer version", async () => {
    const older = landofile({
      recipeBlock: [
        "recipe:",
        "  id: lamp",
        "  options:",
        '    php: "8.3"',
        PRODUCER_YAML({ manifestVersion: "0.0.1" }),
        "  version: 0.0.1",
      ].join("\n"),
    });
    await withApp(older, async (cwd) => {
      const result = await explain(cwd);
      expect(blockedReason(result)).toBe("identity-mismatch");
      expect(result.recipe?.version).toBe("0.0.1");
      expect(optionNamed(result, "php").references.length).toBeGreaterThan(0);
    });
  });

  it("blocks a Landofile that carries includes", async () => {
    await withApp(landofile({ extra: "includes:\n  - ./extra.yml" }), async (cwd) => {
      const result = await explain(cwd);
      expect(blockedReason(result)).toBe("includes-present");
      expect(optionNamed(result, "php").references.length).toBeGreaterThan(0);
      expect(optionNamed(result, "php").takenOver).toEqual([]);
    });
  });

  it("blocks a programmatic Landofile without executing it", async () => {
    await withApp(
      'throw new Error("app:config:explain must never execute .lando.ts");\n',
      async (cwd) => {
        const result = await explain(cwd);
        expect(result.form).toBe("programmatic");
        expect(blockedReason(result)).toBe("programmatic-landofile");
        expect(result.options).toEqual([]);
      },
      { fileName: ".lando.ts" },
    );
  });

  it("blocks a dual-form Landofile while still reporting YAML facts", async () => {
    await withApp(landofile(), async (cwd) => {
      writeFileSync(
        join(cwd, ".lando.ts"),
        'throw new Error("app:config:explain must never execute .lando.ts");\n',
      );
      const result = await explain(cwd);
      expect(result.form).toBe("declarative");
      expect(blockedReason(result)).toBe("programmatic-landofile");
      expect(result.recipe?.producer).toEqual(lampProducer);
      expect(optionNamed(result, "php").value).toBe(DEFAULT_PHP_VERSION);
      expect(optionNamed(result, "php").takenOver).toEqual([]);
    });
  });

  it("fails with LandofileNotFoundError when no Landofile is in scope", async () => {
    await withApp(undefined, async (cwd) => {
      const exit = await Effect.runPromise(Effect.result(appConfigExplain({ cwd })));
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") expect(exit.failure._tag).toBe("LandofileNotFoundError");
    });
  });

  it("never rewrites the Landofile it reads", async () => {
    await withApp(landofile(), async (cwd) => {
      const path = join(cwd, ".lando.yml");
      const before = await Bun.file(path).text();
      await explain(cwd);
      expect(await Bun.file(path).text()).toBe(before);
    });
  });

  it("returns a tagged truncated report when current expression enumeration exceeds its limit", async () => {
    const references = Array.from(
      { length: 140 },
      (_, index) => `  service${index}:\n    type: "php:{{ recipe.php }}"`,
    ).join("\n");
    await withApp(landofile({ extra: references }), async (cwd) => {
      const result = await explain(cwd);
      expect(result.bounds._tag).toBe("truncated");
      expect(optionNamed(result, "php").references.length).toBeLessThan(140);
      if (result.bounds._tag === "truncated") expect(result.bounds.omitted.references).toBeGreaterThan(0);
      expect(Schema.is(AppConfigExplainResultSchema)(result)).toBe(true);
    });
  });

  it("decodes and renders through the published result schema", async () => {
    await withApp(landofile({ php: "8.2", appserverType: "php:8.2" }), async (cwd) => {
      const result = await explain(cwd);
      const decoded = Schema.decodeUnknownSync(AppConfigExplainResultSchema)(
        JSON.parse(JSON.stringify(Schema.encodeSync(AppConfigExplainResultSchema)(result))),
      );
      expect(decoded.comparison.status).toBe("matched");

      const text = renderAppConfigExplainResult(result);
      expect(text).toContain("Recipe: lamp");
      expect(text).toContain("chosen-by-value");
      expect(text).toContain("taken over");
    });
  });

  it("sends a Lando 3 file to conversion, as loading it does", async () => {
    const detail = expect.stringContaining(".lando.yml is written for Lando 3. Convert it");
    const remediation = expect.stringContaining("lando app:config:translate --from lando3 --write");
    await withApp("name: app\nrecipe: lamp\n", async (cwd) => {
      expect((await explain(cwd)).comparison).toEqual({
        status: "blocked",
        reason: "invalid-provenance",
        detail,
        remediation,
      });
    });
    // Lando 4 can't parse this one at all.
    await withApp("name: app\nrecipe: lamp\nconfig: {php: '8.3',\n  via: nginx}\n", async (cwd) => {
      await expect(explain(cwd)).rejects.toMatchObject({ message: detail, remediation });
    });
  });

  it("renders a blocked report with its remediation", async () => {
    await withApp(landofile({ recipeBlock: "recipe:\n  id: lamp" }), async (cwd) => {
      const text = renderAppConfigExplainResult(await explain(cwd));
      expect(text).toContain("blocked");
      expect(text).toContain("invalid-provenance");
    });
  });

  it("explains recipe provenance even when host configuration is invalid", async () => {
    // Given
    await withApp(landofile(), async (cwd) => {
      const previous = new Map<string, string>();
      for (const [key, value] of Object.entries(process.env)) {
        if (key.startsWith("LANDO_") && value !== undefined) {
          previous.set(key, value);
          delete process.env[key];
        }
      }
      process.env.LANDO_USER_CONF_ROOT = cwd;
      process.env.LANDO_USER_DATA_ROOT = join(cwd, "data");
      process.env.LANDO_USER_CACHE_ROOT = join(cwd, "cache");
      writeFileSync(
        join(cwd, "config.yml"),
        "hostEvents:\n  pre-start:\n    - echo invalid-container-step\n",
      );
      try {
        // When
        const result = await explain(cwd);
        // Then
        expect(result.comparison.status).toBe("matched");
        expect(optionNamed(result, "php").value).toBe(DEFAULT_PHP_VERSION);
      } finally {
        for (const key of Object.keys(process.env)) if (key.startsWith("LANDO_")) delete process.env[key];
        for (const [key, value] of previous) process.env[key] = value;
      }
    });
  });
});
