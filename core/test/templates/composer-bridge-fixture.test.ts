import { expect, test } from "bun:test";
import { compileTemplateSource } from "@lando/scaffold/template";
import { Result } from "effect";
import parity from "../../container-helper/testdata/composer-project-parity.json";

type CandidateStep = {
  id: string;
  when?: string;
  run: { environment: string; argv: string[] };
};

const template = await Bun.file(new URL("fixtures/composer-bridge/template.yml", import.meta.url)).text();
const candidate = Bun.YAML.parse(template) as {
  environments: Record<string, { type: string }>;
  questions: { name: string; type: string; message: string; default?: unknown }[];
  steps: CandidateStep[];
};

test("Composer bridge fixture records the legacy command and hook order for both script choices", () => {
  expect(candidate.environments).toEqual({ php: { type: "php:8.4" } });
  const steps = new Map(candidate.steps.map((step) => [step.id, step]));
  expect(candidate.steps.map((step) => step.id)).toEqual([
    "generate-project",
    "root-hook",
    "install",
    "install-without-scripts",
    "create-hook",
  ]);
  for (const { run } of candidate.steps) {
    expect(run.environment).toBe("php");
  }
  expect(candidate.questions.find(({ name }) => name === "version")).toEqual({
    name: "version",
    type: "text",
    message: "Package version constraint",
  });
  expect(steps.get("generate-project")?.run.argv).toEqual([
    "composer",
    "create-project",
    "--no-interaction",
    "--no-install",
    "--no-scripts",
    "--",
    "{{ answers.package }}",
    ".",
    "{{ answers.version }}",
  ]);
  expect(steps.get("root-hook")?.run.argv).toEqual(["composer", "run-script", "post-root-package-install"]);
  expect(steps.get("install")?.run.argv).toEqual(["composer", "install", "--no-interaction"]);
  expect(steps.get("install-without-scripts")?.run.argv).toEqual([
    "composer",
    "install",
    "--no-interaction",
    "--no-scripts",
  ]);
  expect(steps.get("create-hook")?.run.argv).toEqual(["composer", "run-script", "post-create-project-cmd"]);

  const call = ({ run: { argv } }: CandidateStep) =>
    argv[1] === "run-script" ? `run-script ${argv.at(-1)}` : argv[1];
  for (const [id, condition] of [
    ["hooks-around-install", "{{ answers.scripts }}"],
    ["no-scripts", "{{ not(answers.scripts) }}"],
  ]) {
    const expected = parity.find((entry) => entry.id === id);
    if (expected === undefined) throw new Error(`Missing Composer parity case: ${id}`);
    expect(
      candidate.steps.filter((step) => step.when === undefined || step.when === condition).map(call),
    ).toEqual(expected.calls);
  }
});

test("the catalog compiler refuses the draft's execution environment and argv independently", () => {
  const source = "id: composer-project\ntitle: Composer project\ndescription: Fixture\nversion: 0.1.0\n";
  expect(Result.isSuccess(compileTemplateSource(source, false, "bundled"))).toBe(true);
  for (const [declaration, field] of [
    ["environments:\n  php:\n    type: php:8.4\n", "environments"],
    ["steps:\n  - id: generate\n    run:\n      environment: php\n      argv:\n        - composer\n", "run"],
  ] as const) {
    const result = compileTemplateSource(source + declaration, false, "bundled");
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("TemplateManifestError");
      expect(result.failure.issues.some((issue) => issue.path.includes(field))).toBe(true);
    }
  }
});

test("Craft installs through the recipe task after generating without Composer scripts", async () => {
  const { source } = await import("../../src/recipes/builtin/craft/source.ts");
  const manifest = await Bun.file(new URL("fixtures/craft-governed/template.yml", import.meta.url)).text();
  expect(Bun.YAML.parse(manifest)).toMatchObject({
    lando: { recipe: source.id },
    steps: [
      { lando: true },
      { command: "app:start" },
      {
        template: "composer-project",
        answers: { package: "craftcms/craft", version: "^5", scripts: false },
      },
      {
        task: "craft-install",
        flags: { email: "admin@example.com", username: "admin", "site-name": "Craft" },
      },
    ],
  });
  expect(parity.find((entry) => entry.id === "no-scripts")?.attempts[0]?.args).toEqual([
    "--no-scripts",
    "craftcms/craft",
    "^5",
  ]);
  expect(source.config.tooling["craft-install"]).toMatchObject({
    service: "appserver",
    cmd: [":php-local", "craft", "install", "--site-url={{ services.appserver.url }}", "--interactive=0"],
  });
});

test("the private Composer entry owns deterministic bundled inputs without public catalog exposure", async () => {
  const { composerInternalBundle } = await import(
    "../../src/cli/templates/internal-bundles/composer/entry.ts"
  );
  const { findBundledTemplate, listBundledTemplates } = await import("@lando/scaffold/bundled-templates");
  const { MCP_BUILT_IN_COMMAND_FACTS } = await import("../../src/cli/commands/meta/mcp-registry.ts");
  const { buildCatalog, computeEffectiveAllowlist } = await import("@lando/mcp/catalog");
  const { builtInSpec } = await import("../_support/built-in-specs.ts");
  const createSpec = builtInSpec("apps:create");
  const listSpec = builtInSpec("meta:templates:list");
  const { identity, source, digestInputs } = composerInternalBundle;
  expect(identity).toEqual({
    sourceKind: "bundled",
    packageName: "@lando/core",
    templateId: "composer-project",
    manifestVersion: "0.1.0",
  });
  expect(digestInputs).toEqual(["lando:internal-template:v1", identity, source]);
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(digestInputs)).digest("hex");
  expect(digest).toBe("aad74f481a2a71a72ffed61795cfc24275b56af28962eb1190f866674f69e422");
  expect(listBundledTemplates().some(({ id }) => id === identity.templateId)).toBe(false);
  expect(findBundledTemplate(identity.templateId)).toBeUndefined();
  const mcp = buildCatalog({
    builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
    commandEntries: [
      { kind: "command", spec: createSpec },
      { kind: "command", spec: listSpec },
    ],
    effective: computeEffectiveAllowlist({ defaults: [createSpec.id, listSpec.id] }),
  });
  expect(mcp.tools.length).toBeGreaterThan(0);
  expect(JSON.stringify(mcp.tools)).not.toContain(identity.templateId);
});

test("the private Composer entry declares the legacy argv boundaries and script conditions", async () => {
  const { composerInternalBundle } = await import(
    "../../src/cli/templates/internal-bundles/composer/entry.ts"
  );
  const { answers, steps } = composerInternalBundle.source;
  expect(answers).toEqual({
    package: { type: "text", required: true },
    version: { type: "text", required: false },
    scripts: { type: "boolean", default: true },
  });
  expect(steps[0]).toEqual({
    id: "generate-project",
    directory: "staging",
    argv: [
      "composer",
      "create-project",
      { publicAnswer: "package" },
      ".",
      { optionalPublicAnswer: "version" },
      "--no-install",
      "--no-scripts",
      "--no-interaction",
    ],
  });
  expect(steps.slice(1)).toEqual([
    {
      id: "root-hook",
      directory: "project",
      scripts: true,
      declaredHook: "post-root-package-install",
      argv: ["composer", "run-script", "post-root-package-install"],
    },
    {
      id: "install",
      directory: "project",
      scripts: true,
      argv: ["composer", "install", "--no-interaction"],
    },
    {
      id: "install-without-scripts",
      directory: "project",
      scripts: false,
      argv: ["composer", "install", "--no-interaction", "--no-scripts"],
    },
    {
      id: "create-hook",
      directory: "project",
      scripts: true,
      declaredHook: "post-create-project-cmd",
      argv: ["composer", "run-script", "post-create-project-cmd"],
    },
  ]);
});
