import { describe, expect, test } from "bun:test";
import { buildBugReport, renderJsonBugReport, renderPlainBugReport } from "../../src/cli/bug-report.ts";

test("renders structured issues when the error tag has no special renderer", () => {
  // Given
  const error = {
    _tag: "CustomValidationError",
    message: "Invalid manifest.",
    remediation: "Remove contributes.unsupported.",
    issues: [{ path: ["contributes", "unsupported"], message: "Unexpected key" }],
  };

  // When
  const report = buildBugReport({
    error,
    context: { commandId: "meta:plugin:link", cacheRoot: "/tmp/lando-cache" },
  });
  const output = renderPlainBugReport(report);

  // Then
  expect(output).toContain("contributes.unsupported: Unexpected key");
  expect(JSON.parse(renderJsonBugReport(report)).issues).toEqual(error.issues);
});

test("renders failure members once with paths, locations, issues and individual remediation", () => {
  // Given a field-generic aggregate, not a special Landofile error tag.
  const error = {
    _tag: "CustomAggregateError",
    message: "Loading failed with 2 problems.",
    remediation: "Fix both problems.",
    failures: [
      {
        _tag: "IncludeError",
        path: ["includes", 0],
        filePath: "/app/.lando.yml",
        sourceFile: "/app/loader.yml",
        layer: "canonical",
        line: 3,
        column: 5,
        message: "Missing fragment.",
        remediation: "Correct the first path.",
      },
      {
        _tag: "ValidationError",
        path: ["includes", 1],
        source: { file: "/app/.lando.local.yml", layer: "local", path: ["includes", 1] },
        message: "Invalid fragment.\u001b[2J",
        issues: [{ path: ["services", "web", "ports", 0], message: "Invalid port" }],
        remediation: "Replace private-token safely.",
      },
    ],
  };
  // When projected and rendered through the real bug-report surface.
  const report = buildBugReport({
    error,
    context: { commandId: "app:start", cacheRoot: "/tmp/lando-cache" },
    sourceEnv: { SECRET_TOKEN: "private-token" },
  });
  const output = renderPlainBugReport(report);
  // Then each member is actionable without duplicating the list or becoming a Cause peer.
  expect(output).toContain("includes[0]: Missing fragment.");
  expect(output).toContain("at /app/.lando.yml:3:5 (canonical layer)");
  expect(output).toContain("at /app/.lando.local.yml (local layer)");
  expect(output).toContain("services.web.ports[0]: Invalid port");
  expect(output).toContain("↳ Correct the first path.");
  expect(output).toContain("↳ Replace [redacted] safely.");
  expect(output).not.toContain("private-token");
  expect(output.match(/Missing fragment\./gu)).toHaveLength(1);
  expect(output.match(/Fix both problems\./gu)).toHaveLength(1);
  expect(output.indexOf("↳ Correct the first path.")).toBeLessThan(output.indexOf("↳ Fix both problems."));
  expect(output).not.toContain("\u001b");
  expect(report.additionalErrors).toBeUndefined();
  // The JSON diagnostic record keeps the members structured, redacted, and out of the flattened fields.
  const json = JSON.parse(renderJsonBugReport(report));
  expect(json.failures).toMatchObject([
    { _tag: "IncludeError", path: ["includes", 0], remediation: "Correct the first path." },
    { _tag: "ValidationError", path: ["includes", 1], remediation: "Replace [redacted] safely." },
  ]);
  expect(JSON.stringify(json)).not.toContain("private-token");
});

test("formats standalone structured path fields with bracket indexes", () => {
  const report = buildBugReport({
    error: {
      _tag: "ExpressionError",
      message: "Missing value.",
      remediation: "Set it.",
      path: ["includes", 2, "when"],
    },
    context: { commandId: "app:start", cacheRoot: "/tmp/lando-cache" },
  });
  expect(renderPlainBugReport(report)).toContain("path: includes[2].when");
});

test("renders a project-file issue source ahead of its Landofile path", () => {
  const report = buildBugReport({
    error: {
      _tag: "LandofileValidationError",
      message: "Landofile has invalid values.",
      file: "/app/apps/web/.nvmrc",
      remediation: "Make both project files describe compatible Node versions.",
      issues: [
        {
          path: ["services", "web"],
          message: '.nvmrc constraint "lts/*" conflicts with package.json engines.node "^24".',
          suggestion: "Make both project files describe compatible Node versions.",
          source: { layer: "project-file", file: "/app/apps/web/.nvmrc", path: [] },
        },
      ],
    },
    context: { commandId: "app:start", cacheRoot: "/tmp/lando-cache" },
  });
  const output = renderPlainBugReport(report);
  expect(output).toContain(
    '/app/apps/web/.nvmrc: services.web: .nvmrc constraint "lts/*" conflicts with package.json engines.node "^24".',
  );
  expect(output).not.toContain("(authored )");
});

test.each([
  [
    { layer: "recipe", recipe: "lamp", path: ["variants", 0, "when"] },
    "variants[0].when: Condition reads undeclared option 'php'. (recipe lamp)",
  ],
  [
    { layer: "recipe", recipe: "parent", file: "/recipes/parent/recipe.yml", path: ["variants", 0, "when"] },
    "/recipes/parent/recipe.yml: variants[0].when: Condition reads undeclared option 'php'. (recipe parent)",
  ],
] as const)("names the declaring recipe of a recipe issue %#", (source, line) => {
  const report = buildBugReport({
    error: {
      _tag: "RecipeManifestValidationError",
      message: "Condition reads undeclared option 'php'.",
      source: "child",
      remediation: "Correct the indicated source declaration.",
      issues: [
        { path: ["variants", 0, "when"], message: "Condition reads undeclared option 'php'.", source },
      ],
    },
    context: { commandId: "meta:recipes:validate", cacheRoot: "/tmp/lando-cache" },
  });
  expect(renderPlainBugReport(report)).toContain(line);
});

test("renders a project-file field path next to the Landofile issue path", () => {
  const report = buildBugReport({
    error: {
      _tag: "LandofileValidationError",
      message: "Invalid configuration.",
      file: "/app/package.json",
      remediation: "Fix each listed value.",
      issues: [
        {
          path: ["services", "app"],
          message: "Invalid manager.",
          source: { layer: "project-file", file: "/app/package.json", path: ["packageManager"] },
        },
      ],
    },
    context: { commandId: "app:start", cacheRoot: "/tmp/lando-cache" },
  });
  const output = renderPlainBugReport(report);

  expect(output).toMatch(/\/app\/package\.json: services\.app:[^\n]*\(authored packageManager\)/u);
});

describe("diagnostics at secret-named paths (#3191)", () => {
  // Given issues and nested failure members whose paths end in secret-named keys, and
  // diagnostic text that carries a registered value, a pattern secret, and a quoted
  // value that spans output lines.
  const error = {
    _tag: "LandofileValidationError",
    message: "Landofile has invalid values.",
    remediation: "Fix each listed value.",
    issues: [
      {
        path: ["services", "web", "environment", "API_TOKEN"],
        message: 'Unexpected token "+" in expression.',
      },
      {
        path: ["services", "web", "environment", "PASSWORD"],
        message: "Rejected password=hunter2 here.",
        suggestion: "Replace registered-secret with a reference.",
      },
    ],
    failures: [
      {
        _tag: "LandofileIncludeError",
        path: ["services", "db", "environment", "DB_PASSWORD"],
        message: "Expected string",
        remediation: "Quote the value.",
        issues: [{ path: ["services", "db", "environment", "SESSION_SECRET"], message: "Missing key" }],
        failures: [
          {
            _tag: "LandofileExpressionError",
            path: ["services", "db", "environment", "API_KEY"],
            message: "Unknown function nope().",
            remediation: "Call a supported function.",
          },
        ],
        outputTail: 'export password="first\nsecond-line"\ndone',
      },
    ],
  };
  const render = () =>
    renderPlainBugReport(
      buildBugReport({
        error,
        context: { commandId: "app:start", cacheRoot: "/tmp/lando-cache" },
        sourceEnv: { SECRET_TOKEN: "registered-secret" },
      }),
    );

  test("prints each issue and failure message after its path", () => {
    // When
    const output = render();
    // Then
    for (const line of [
      'services.web.environment.API_TOKEN: Unexpected token "+" in expression.',
      "services.db.environment.DB_PASSWORD: Expected string",
      "  services.db.environment.SESSION_SECRET: Missing key",
      "services.db.environment.API_KEY: Unknown function nope().",
    ])
      expect(output).toContain(line);
  });

  test("still masks registered values and secret patterns inside each component", () => {
    // When
    const output = render();
    // Then
    expect(output).toContain(
      "services.web.environment.PASSWORD: Rejected password=[redacted] here. Replace [redacted] with a reference.",
    );
    for (const secret of ["hunter2", "registered-secret", "first", "second-line"])
      expect(output).not.toContain(secret);
  });
});

test("a refused template shows which SSH agent setting reaches the host", () => {
  const text = renderPlainBugReport(
    buildBugReport(
      {
        error: {
          _tag: "TemplatePolicyError",
          message: "The template exposes the host.",
          hostExposures: ["agent-forwarding: sshAgent.mode"],
        },
        context: { commandId: "apps:create" },
      },
      true,
    ),
  );
  expect(text).toContain("  - agent-forwarding: sshAgent.mode");
  expect(text).not.toContain("omitted");
});
