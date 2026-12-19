import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderConfigLintResult } from "@lando/core/cli/operations";
import { composeServiceDispositions } from "@lando/sdk/landofile";
import { ConfigLintResult, formatValidationIssuePath } from "@lando/sdk/schema";
import { Schema } from "effect";
import { type RunResult, lastEnvelope, runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

const deployReplicasRemediation = composeServiceDispositions["deploy.replicas"]?.remediation;
if (deployReplicasRemediation === undefined) {
  throw new Error("deploy.replicas must declare Compose rejection remediation");
}

const parseEnvelopeResult = <A>(stdout: string): A => {
  const envelope = JSON.parse(stdout) as { readonly ok?: boolean; readonly result?: unknown };
  expect(envelope.ok).toBe(true);
  return envelope.result as A;
};

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-config-lint-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runCli = (args: ReadonlyArray<string>, cwd: string): Promise<RunResult> =>
  runSource({ root: cwd }, args);

const missingDependency = "    depends_on:\n      - missing\n";
const webService = "services:\n  web:\n    image: nginx\n";

test("refresh reports both authored files when default routes collide across layers", async () => {
  await withTempCwd(async (dir) => {
    const canonical = join(dir, ".lando.yml");
    const local = join(dir, ".lando.local.yml");
    await writeFile(canonical, "name: route-plan\nservices:\n  pma_theme:\n    type: nginx\n");
    await writeFile(local, "services:\n  pma-theme:\n    type: nginx\n");

    const refresh = await runCli(["app:cache:refresh", "--format=json"], dir);
    expect(refresh.exitCode).toBe(1);
    expect(JSON.parse(refresh.stdout)).toMatchObject({
      ok: false,
      error: {
        _tag: "RouteInputError",
        path: ["services", "pma-theme"],
        file: local,
        otherPath: ["services", "pma_theme"],
        otherFile: canonical,
      },
    });
  });
});

test.each([
  {
    sourceFile: "fragment.yml",
    layers: {
      ".lando.yml": "name: attributed\nincludes:\n  - ./fragment.yml\n",
      "fragment.yml": webService + missingDependency,
    },
  },
  {
    sourceFile: ".lando.local.yml",
    layers: {
      ".lando.yml": `name: attributed\n${webService}`,
      ".lando.local.yml": `services:\n  web:\n${missingDependency}`,
    },
  },
  {
    sourceFile: ".lando.ts",
    layers: {
      ".lando.ts":
        'export default { name: "attributed", services: { web: { image: "nginx", depends_on: ["missing"] } } };\n',
    },
  },
])("refresh and lint locate a planner failure in $sourceFile", async ({ layers, sourceFile }) => {
  await withTempCwd(async (dir) => {
    for (const [file, content] of Object.entries(layers)) await writeFile(join(dir, file), content);

    const file = join(dir, sourceFile);
    const path = ["services", "web", "depends_on"];
    const issue = { path, source: { file, path } };
    const trust = sourceFile.endsWith(".ts") ? ["--trust-project"] : [];
    const refresh = await runCli([...trust, "app:cache:refresh", "--format=json"], dir);
    expect(refresh.exitCode).toBe(1);
    expect(JSON.parse(refresh.stdout)).toMatchObject({
      ok: false,
      error: { _tag: "LandofileValidationError", file, issues: [issue] },
    });

    const lint = await runCli([...trust, "app:config:lint", "--format=json"], dir);
    expect(lint.exitCode).toBe(1);
    expect(parseEnvelopeResult<ConfigLintResult>(lint.stdout)).toMatchObject({
      file,
      valid: false,
      violations:
        trust.length === 0
          ? [{ ...issue, rule: "landofile.validation" }]
          : expect.arrayContaining([
              expect.objectContaining({
                ...issue,
                rule: "landofile.validation",
                source: expect.objectContaining(issue.source),
              }),
              expect.objectContaining({
                rule: "landofile.host-access",
                severity: "info",
                reason: "typescript",
              }),
            ]),
    });
  });
});

describe("renderConfigLintResult", () => {
  const unredacted = (component: string) => component;
  const restoreExitCode = <T>(run: () => T): T => {
    const previous = process.exitCode;
    try {
      return run();
    } finally {
      process.exitCode = previous ?? 0;
    }
  };

  test("a valid result renders cleanly and does not flip the exit code", () => {
    const result: ConfigLintResult = {
      app: "ok",
      file: "/x/.lando.yml",
      landofile: "/x/.lando.yml",
      valid: true,
      violations: [],
    };
    restoreExitCode(() => {
      const before = process.exitCode;
      const text = renderConfigLintResult(result, unredacted);
      expect(text).toContain("no config lint findings");
      expect(process.exitCode).toBe(before);
    });
  });

  test("a valid result with warnings renders the warning tier without flipping the exit code", () => {
    const result: ConfigLintResult = {
      app: "ok",
      file: "/x/.lando.yml",
      landofile: "/x/.lando.yml",
      valid: true,
      violations: [
        {
          rule: "env-file.literal",
          severity: "warning",
          path: ["serviceDefaults", "env_file", 0],
          message: "Double-quoted value for PATH decodes differently from its raw text.",
          suggestion: "Quote the value with single quotes to keep the raw text.",
          line: 1,
        },
      ],
    };
    restoreExitCode(() => {
      const before = process.exitCode;
      const text = renderConfigLintResult(result, unredacted);
      expect(text).toContain("1 config lint finding");
      expect(text).toContain("warning [env-file.literal]");
      expect(text).toContain("decodes differently from its raw text");
      expect(process.exitCode).toBe(before);
    });
  });

  test("an invalid result renders violations without changing process.exitCode", () => {
    const result: ConfigLintResult = {
      app: "bad",
      file: "/x/.lando.yml",
      landofile: "/x/.lando.yml",
      valid: false,
      violations: [
        {
          rule: "landofile.validation",
          severity: "error",
          path: ["bogus"],
          message: "is unexpected",
          suggestion: "Remove the unsupported key",
        },
      ],
    };
    restoreExitCode(() => {
      process.exitCode = 37;
      const text = renderConfigLintResult(result, unredacted);
      expect(text).toContain("bogus");
      expect(text).toContain("fix:");
      expect(process.exitCode).toBe(37);
    });
  });

  test("ConfigLintResult schema encodes the structured lint result faithfully", () => {
    const result: ConfigLintResult = {
      app: "bad",
      file: "/x/.lando.yml",
      landofile: "/x/.lando.yml",
      valid: false,
      violations: [
        { rule: "landofile.validation", severity: "error", path: ["bogus"], message: "is unexpected" },
      ],
    };
    restoreExitCode(() => {
      const encoded = Schema.encodeSync(ConfigLintResult)(result);
      expect(encoded).toEqual(result);
    });
  });
});

describe("lando app:config:lint (source dispatch)", () => {
  test("an unchanged wrong type is one readable machine finding with both scopes", async () => {
    // Given
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: wrong-type\nservices:\n  api:\n    allowOverride: maybe\n",
      );
      // When
      const result = await runCli(["app:config:lint", "--format=json"], dir);
      // Then
      expect(result.exitCode).toBe(1);
      const envelope = Schema.decodeUnknownSync(
        Schema.Struct({ ok: Schema.Literal(true), result: ConfigLintResult }),
      )(JSON.parse(result.stdout));
      expect(envelope.result.violations).toEqual([
        expect.objectContaining({
          rule: "landofile.validation",
          path: ["services", "api", "allowOverride"],
          message: "Expected boolean",
          scopes: ["fragment", "effective"],
        }),
      ]);
    });
  });

  test.each([
    ["overlong label", "a".repeat(64), "\n    type: compose\n    image: alpine", ["fragment", "effective"]],
    ["invalid reset target", "bad/name", " !reset", ["fragment"]],
  ] as const)("reports one schema finding for a service key with %s", async (_case, key, body, scopes) => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), `name: key-check\nservices:\n  ${key}:${body}\n`);
      const result = await runCli(["app:config:lint", "--format=json"], dir);
      const envelope = Schema.decodeUnknownSync(
        Schema.Struct({ ok: Schema.Literal(true), result: ConfigLintResult }),
      )(JSON.parse(result.stdout));
      expect(result.exitCode).toBe(1);
      expect(envelope.result.violations).toEqual([
        expect.objectContaining({ rule: "landofile.validation", path: ["services", key], scopes }),
      ]);
    });
  });

  test("an overlay typo is one machine record listing both scopes", async () => {
    // Given
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: merged-scopes\n");
      await writeFile(join(dir, ".lando.local.yml"), "services:\n  web:\n    imagee: nginx\n");
      // When
      const result = await runCli(["app:config:lint", "--format=json"], dir);
      // Then
      expect(result.exitCode).toBe(1);
      const envelope = Schema.decodeUnknownSync(
        Schema.Struct({ ok: Schema.Literal(true), result: ConfigLintResult }),
      )(JSON.parse(result.stdout));
      expect(envelope.result.valid).toBe(false);
      expect(envelope.result.violations).toEqual([
        expect.objectContaining({
          rule: "landofile.validation",
          path: ["services", "web", "imagee"],
          scopes: ["fragment", "effective"],
          source: {
            file: join(dir, ".lando.local.yml"),
            layer: "local",
            path: ["services", "web", "imagee"],
          },
        }),
      ]);
    });
  });

  test("unknown events return a successful JSON envelope with a lint violation", async () => {
    // Given
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: events\nevents:\n  pre-nope: [echo hi]\n");
      // When
      const result = await runCli(["app:config:lint", "--format=json"], dir);
      // Then
      expect(result.exitCode).toBe(1);
      const envelope = Schema.decodeUnknownSync(
        Schema.Struct({ ok: Schema.Literal(true), result: ConfigLintResult }),
      )(JSON.parse(result.stdout));
      expect(envelope.result.valid).toBe(false);
      expect(envelope.result.violations).toEqual([
        expect.objectContaining({ rule: "landofile.event", path: ["events", "pre-nope"] }),
      ]);
    });
  });
  test("resolved service and route errors are lint violations rather than a failed envelope", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        'name: resolved-errors\nservices:\n  db:\n    type: postgres:16\n    environment:\n      PGPORT: "5433"\n  web:\n    type: nginx\n    hostnames: [bad_host!]\n    routes:\n      - hostname: "{{ app.name }}_bad.lndo.site"\n      - hostname: ok.lndo.site\n        pathPrefix: no-slash\n',
      );
      const result = await runCli(["app:config:lint", "--format=json"], dir);
      expect(result.exitCode).toBe(1);
      const parsed = parseEnvelopeResult<ConfigLintResult>(result.stdout);
      expect(parsed.valid).toBe(false);
      expect(parsed.violations.map((issue) => issue.path)).toEqual([
        ["services", "db", "environment", "PGPORT"],
        ["services", "web", "routes", 0, "hostname"],
        ["services", "web", "routes", 1, "pathPrefix"],
        ["services", "web", "hostnames", 0],
      ]);
      expect(
        parsed.violations.every(
          (issue) =>
            issue.source !== undefined &&
            "file" in issue.source &&
            issue.source.file === join(dir, ".lando.yml"),
        ),
      ).toBe(true);
    });
  });
  test("node inference failures name the project file in text and JSON output", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: node-inference\nservices:\n  web:\n    type: node\n");
      await writeFile(join(dir, ".nvmrc"), "lts/*\n");
      await writeFile(join(dir, "package.json"), JSON.stringify({ engines: { node: "^24" } }));

      const json = await runCli(["app:config:lint", "--format=json"], dir);
      expect(json.exitCode).toBe(1);
      const parsed = parseEnvelopeResult<ConfigLintResult>(json.stdout);
      expect(parsed.valid).toBe(false);
      expect(parsed.violations).toMatchObject([
        {
          rule: "landofile.service",
          path: ["services", "web"],
          source: { layer: "project-file", file: join(dir, ".nvmrc"), path: [] },
        },
      ]);

      const text = await runCli(["app:config:lint"], dir);
      expect(text.exitCode).toBe(1);
      expect(text.stdout).toContain(join(dir, ".nvmrc"));
      expect(text.stdout).toContain("services.web");
      expect(text.stdout).toContain("project-file layer");
    });
  });
  test("packageManager failures name the manifest field in JSON and text", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        'name: node-package-manager\nservices:\n  web:\n    type: "node:22"\n',
      );
      await writeFile(join(dir, "package.json"), JSON.stringify({ packageManager: "yarn@latest" }));

      const json = await runCli(["app:config:lint", "--format=json"], dir);
      expect(json.exitCode).toBe(1);
      const parsed = parseEnvelopeResult<ConfigLintResult>(json.stdout);
      expect(parsed.valid).toBe(false);
      expect(parsed.violations).toMatchObject([
        {
          rule: "landofile.service",
          path: ["services", "web"],
          source: { layer: "project-file", file: join(dir, "package.json"), path: ["packageManager"] },
        },
      ]);

      const text = await runCli(["app:config:lint"], dir);
      expect(text.exitCode).toBe(1);
      expect(text.stdout).toContain("package.json");
      expect(text.stdout).toContain("packageManager");
      expect(text.stdout).toContain("project-file layer");
    });
  });
  test("warning-only lint renders its stable rule and exits successfully", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        'name: warning\nservices:\n  web:\n    type: node:lts\n    healthcheck: [CMD, "echo ready"]\n',
      );
      const result = await runCli(["app:config:lint"], dir);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("healthcheck.bare-compose-marker");
      expect(result.stdout).toContain("warning");
    });
  });

  test.each(["text", "json"])("env-file warnings exit successfully in %s output", async (format) => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: env-warning\nserviceDefaults:\n  env_file: runtime.env\n",
      );
      await writeFile(join(dir, "runtime.env"), 'PATH="C:\\new"\n');
      const result = await runCli(["app:config:lint", ...(format === "text" ? [] : ["--format=json"])], dir);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("env-file.literal");
      if (format === "json") {
        const parsed = parseEnvelopeResult<ConfigLintResult>(result.stdout);
        expect(parsed.valid).toBe(true);
        expect(parsed.violations).toMatchObject([{ rule: "env-file.literal", severity: "warning" }]);
        expect("warnings" in parsed).toBe(false);
      }
    });
  });

  test.each(["NAME\n", undefined])("env-file errors fail the JSON lint verdict (%s)", async (content) => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: env-error\nserviceDefaults:\n  env_file: runtime.env\n",
      );
      if (content !== undefined) await writeFile(join(dir, "runtime.env"), content);
      const result = await runCli(["app:config:lint", "--format=json"], dir);
      expect(result.exitCode).toBe(1);
      const parsed = parseEnvelopeResult<ConfigLintResult>(result.stdout);
      expect(parsed.valid).toBe(false);
      expect(parsed.violations).toMatchObject([
        { rule: content === undefined ? "env-file.read" : "env-file.syntax", severity: "error" },
      ]);
    });
  });
  test("help --all lists lint under app:config:lint with no bare config:lint alias", async () => {
    await withTempCwd(async (dir) => {
      const help = await runCli(["help", "--all"], dir);
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toMatch(/^\s+app:config:lint\s/mu);
      expect(help.stdout).not.toMatch(/^\s+config:lint\s/mu);
    });
  });

  test("a clean Landofile exits 0 with a no-violations message", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: clean-app\nrecipe: lamp\n");
      const result = await runCli(["app:config:lint"], dir);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("no config lint findings");
    });
  });

  test("--format=json on a clean Landofile emits a valid ConfigLintResult", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: json-app\nrecipe: lamp\n");
      const result = await runCli(["app:config:lint", "--format=json"], dir);
      expect(result.exitCode).toBe(0);
      const parsed = parseEnvelopeResult<ConfigLintResult>(result.stdout);
      expect(parsed.valid).toBe(true);
      expect(parsed.app).toBe("json-app");
      expect(parsed.violations).toHaveLength(0);
    });
  });

  test("--format=json on a TS-only Landofile emits a valid ConfigLintResult", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.ts"),
        'export default { name: "ts-json-app", services: { web: { image: "node:lts" } } };\n',
      );

      const denied = await runCli(["app:config:lint", "--format=json"], dir);
      expect(denied.exitCode).toBe(1);
      expect(JSON.parse(denied.stdout)).toMatchObject({
        command: "app:config:lint",
        ok: false,
        error: { _tag: "HostApprovalRequiredError" },
      });
      const result = await runCli(["app:config:lint", "--trust-project", "--format=json"], dir);

      expect(result.exitCode).toBe(0);
      const parsed = parseEnvelopeResult<ConfigLintResult>(result.stdout);
      expect(parsed.valid).toBe(true);
      expect(parsed.app).toBe("ts-json-app");
      expect(parsed.violations).toMatchObject([
        { rule: "landofile.host-access", severity: "info", reason: "typescript" },
      ]);
    });
  });

  test("a schema violation exits non-zero with a structured violation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: bad-app\nbogusKey: nope\n");
      const result = await runCli(["app:config:lint"], dir);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toContain("bogusKey");
    });
  });

  test.each(["json", "yaml"])(
    "--format=%s reports violations with path, message, and suggested fix",
    async (format) => {
      await withTempCwd(async (dir) => {
        await writeFile(join(dir, ".lando.yml"), "name: bad-app\nbogusKey: nope\n");
        const result = await runCli(["app:config:lint", `--format=${format}`], dir);
        expect(result.exitCode).toBe(1);
        const envelope = Schema.decodeUnknownSync(
          Schema.Struct({ ok: Schema.Literal(true), result: ConfigLintResult }),
        )(format === "yaml" ? Bun.YAML.parse(result.stdout) : JSON.parse(result.stdout));
        const parsed = envelope.result;
        expect(parsed.valid).toBe(false);
        const violation = parsed.violations.find((entry) =>
          formatValidationIssuePath(entry.path).includes("bogusKey"),
        );
        expect(violation).toBeDefined();
        expect(typeof violation?.message).toBe("string");
        expect(violation?.suggestion).toBeDefined();
      });
    },
  );

  test("--format=json reports rejected Compose top-level keys with targeted remediation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: bad-app\nprofiles: [dev]\n");
      const result = await runCli(["app:config:lint", "--format=json"], dir);
      expect(result.exitCode).toBe(1);
      const parsed = parseEnvelopeResult<ConfigLintResult>(result.stdout);
      expect(parsed.valid).toBe(false);
      const violation = parsed.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "profiles",
      );
      expect(violation?.suggestion).toContain(
        'The top-level key "profiles" is not a Compose top-level key; profiles is a service-level key',
      );
      expect(violation?.suggestion).toContain("includes:");
    });
  });

  test("--format=json reports a rejected Compose service key with matrix remediation", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: bad-app\nservices:\n  web:\n    deploy:\n      replicas: 3\n",
      );

      const result = await runCli(["app:config:lint", "--format=json"], dir);
      const parsed = parseEnvelopeResult<ConfigLintResult>(result.stdout);
      const violation = parsed.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "services.web.deploy.replicas",
      );

      expect(result.exitCode).toBe(1);
      expect(parsed.valid).toBe(false);
      expect(violation?.suggestion).toBe(deployReplicasRemediation);
    });
  });

  test("--format=json preserves template render diagnostic locations", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "template: definitely-missing\nname: bad-app\n");
      const result = await runCli(["app:config:lint", "--format=json"], dir);
      expect(result.exitCode).toBe(1);
      const parsed = parseEnvelopeResult<ConfigLintResult>(result.stdout);
      expect(parsed.valid).toBe(false);
      const violation = parsed.violations[0];
      expect(formatValidationIssuePath(violation?.path ?? [])).toBe("");
      expect(violation?.line).toBe(1);
      expect(violation?.column).toBe(1);
    });
  });

  test("a missing Landofile fails with init remediation", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["app:config:lint"], dir);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(".lando.yml");
    });
  });
});

test(
  "lint reports a winning root type after a missing include without relaxing strict load",
  async () => {
    await withTempCwd(async (dir) => {
      const file = join(dir, ".lando.yml");
      const typePath = ["services", "web", "type"];
      await writeFile(
        file,
        "name: demo\nincludes: [./missing.yml]\nservices:\n  web:\n    type: no-such-type\n",
      );
      const json = await runCli(["app:config:lint", "--format=json"], dir);
      expect(json.exitCode).toBe(1);
      const partial = parseEnvelopeResult<ConfigLintResult>(json.stdout);
      expect(partial.valid).toBe(false);
      expect(partial.violations).toMatchObject([
        { rule: "landofile.load", path: ["includes", 0] },
        {
          rule: "landofile.service",
          path: typePath,
          scopes: ["effective"],
          source: { file, layer: "canonical", path: typePath },
          line: 5,
          column: 5,
        },
      ]);
      expect(partial.skipped).toMatchObject([
        { stage: "effective", reason: "load-failure", source: { file, path: ["includes", 0] } },
      ]);
      const text = await runCli(["app:config:lint"], dir);
      expect(text.exitCode).toBe(1);
      expect(text.stdout).toContain("Unsupported service type no-such-type");
      expect(text.stdout).toContain(
        "Full effective validation, service resolution, and final planning did not run",
      );
      expect(text.stdout).toContain("Not checked");

      for (const command of ["app:config", "app:plan", "start"]) {
        const strict = await runCli([command, "--format=json"], dir);
        expect(strict.exitCode).toBe(1);
        expect(lastEnvelope(strict.stdout)).toMatchObject({
          ok: false,
          error: { _tag: "LandofileIncludeError" },
        });
      }

      await writeFile(join(dir, "missing.yml"), "services:\n  web:\n    type: nginx\n");
      const repaired = await runCli(["app:config:lint", "--format=json"], dir);
      expect(repaired.exitCode).toBe(1);
      expect(parseEnvelopeResult<ConfigLintResult>(repaired.stdout).violations).toEqual(
        partial.violations.filter(({ rule }) => rule === "landofile.service"),
      );
    });
  },
  sourceCliTestTimeout(6),
);

test(
  "lint withholds dependent checks until a missing include supplies the inputs",
  async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        `name: demo
includes: [./missing.yml]
services:
  web:
    type: nginx
    routes:
      - hostname: demo.lndo.site
        filters:
          - name: strip
            kind: stripPrefix
  node:
    type: node
networks:
  shared:
    name: shared
`,
      );
      await writeFile(join(dir, ".nvmrc"), "not-a-version\n");
      await mkdir(join(dir, "app"));
      await writeFile(join(dir, "app", ".nvmrc"), "24\n");
      const partial = await runCli(["app:config:lint", "--format=json"], dir);
      expect(partial.exitCode).toBe(1);
      expect(parseEnvelopeResult<ConfigLintResult>(partial.stdout).violations).toMatchObject([
        { rule: "landofile.load", path: ["includes", 0] },
      ]);

      await writeFile(
        join(dir, "missing.yml"),
        `services:
  web:
    routes:
      - hostname: demo.lndo.site
        filters:
          - name: strip
            kind: stripPrefix
            prefix: /api
  node:
    packageRoot: ./app
networks:
  shared:
    external: true
`,
      );
      const repaired = await runCli(["app:config:lint", "--format=json"], dir);
      expect(repaired.exitCode, repaired.stdout + repaired.stderr).toBe(0);
      expect(parseEnvelopeResult<ConfigLintResult>(repaired.stdout)).toMatchObject({
        valid: true,
        violations: [],
      });
    });
  },
  sourceCliTestTimeout(2),
);
