import { expect, test } from "bun:test";
import { stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { type ConfigTranslateDiagnostic, ConfigTranslateSourceId } from "@lando/sdk/schema";
import { Effect, Layer, Schema } from "effect";
import {
  type AppConfigTranslateResult,
  AppConfigTranslateResultSchema,
  renderConfigTranslateResult,
  renderTranslateDiagnostics,
} from "../../src/cli/commands/app-config-translate-output.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";

type PhpExtensions = NonNullable<ConfigTranslateDiagnostic["compatibility"]>;

const review = (service: string, change: Partial<PhpExtensions> = {}) =>
  ({
    kind: "needs-review",
    sourceId: ConfigTranslateSourceId.make(".lando.yml"),
    keyPath: ["config", "php"],
    message: `PHP ${service}`,
    remediation: `Review services.${service}`,
    compatibility: {
      _tag: "PhpExtensions",
      service,
      phpVersion: "8.3",
      configured: ["redis"],
      missing: ["apcu", "ldap", "soap"],
      uncertain: [],
      unavailable: ["oauth"],
      appendSelector: `services.${service}.extensions[+]`,
      ...change,
    },
  }) satisfies ConfigTranslateDiagnostic;

const projectRequires = ["redis", "soap", "oauth"];
const web = review("appserver", { projectRequires });
const worker = review("worker", { projectRequires, missing: ["soap", "ldap", "apcu"] });
const preview = {
  mode: "preview",
  inputPath: ".lando.yml",
  translator: "lando3",
  target: "lando4",
  files: [".lando.yml"],
  targets: [{ layer: "canonical", path: ".lando.yml", content: "name: demo\n" }],
  content: "name: demo\n",
  diagnostics: [web, worker],
  deletions: [],
} satisfies AppConfigTranslateResult;
const write = {
  mode: "write",
  inputPath: preview.inputPath,
  target: preview.target,
  written: preview.files,
  removed: [],
  backups: [],
  diagnostics: preview.diagnostics,
  deletions: [],
} satisfies AppConfigTranslateResult;

const commands = (text: string): readonly string[] => text.match(/lando app:config:set .*/gu) ?? [];
const addSoap = [
  "lando app:config:set 'services.appserver.extensions[+]' soap",
  "lando app:config:set 'services.worker.extensions[+]' soap",
] as const;

test("#4282 preview groups equivalent PHP reviews but keeps per-service append commands", () => {
  const text = renderConfigTranslateResult(preview);

  expect(text).toContain("2 needs-review");
  expect(text.match(/\[needs-review\]/gu)).toHaveLength(1);
  expect(text.match(/\.lando\.yml:config\.php/gu)).toHaveLength(1);
  expect(text).toContain("appserver, worker");
  expect(text).toMatch(/composer\.json.*ext-soap[\s\S]*apcu/u);
  expect(commands(text)).toEqual(addSoap);
  expect(Bun.YAML.parse(text)).toEqual({ name: "demo" });
});

test.each(["plain", "lando"] as const)("successful %s write keeps counts and grouped actions", (mode) => {
  const text = stripAnsi(
    renderConfigTranslateResult(write, "table", {
      mode,
      format: "text",
      columns: 80,
      isTTY: true,
      colorMode: "auto",
    }),
  );

  expect(text.startsWith("# ")).toBe(mode === "plain");
  expect(text).toContain("2 needs-review");
  expect(text.match(/\[needs-review\]/gu)).toHaveLength(1);
  expect(commands(text)).toEqual(addSoap);
});

test("blocked write preserves distinct locations and only suggests appends with a selector", () => {
  const { appendSelector: _selector, ...manual } = worker.compatibility;
  const text = renderTranslateDiagnostics([
    { ...web, kind: "unsupported", keyPath: ["legacy"] },
    web,
    {
      ...worker,
      sourceId: ConfigTranslateSourceId.make(".lando.local.yml"),
      keyPath: ["config", "worker"],
      compatibility: manual,
    },
  ]);

  expect(text).toContain("1 unsupported");
  expect(text.match(/\[needs-review\]/gu)).toHaveLength(1);
  expect(text).toContain(".lando.local.yml:config.worker");
  expect(text).toContain(".lando.yml:config.php");
  expect(text).toMatch(/lando app:config\b(?!:)/u);
  expect(commands(text)).toEqual([addSoap[0]]);
});

test.each([
  { phpVersion: "8.6" },
  { configured: [] },
  { missing: ["soap"] },
  { unavailable: [] },
  { uncertain: ["imagick"] },
  { projectRequires: ["ldap"] },
])("keeps distinct PHP assessments separate: %o", (change) => {
  const text = renderTranslateDiagnostics([web, review("worker", { projectRequires, ...change })]);
  expect(text.match(/\[needs-review\]/gu)).toHaveLength(2);
});

test("offers just one example per service without evidence and never interpolates unsafe arguments", () => {
  const text = renderConfigTranslateResult({
    ...preview,
    diagnostics: [
      review("appserver"),
      review("queue-runner", { missing: ["ldap"] }),
      review("worker", { appendSelector: "services.appserver.extensions[+]" }),
      review("web.other"),
      review("queue'; echo unsafe; '"),
      review("queue", { appendSelector: "services.queue.extensions[+]'; echo unsafe" }),
      review("jobs", { missing: ["soap; echo unsafe", "ldap\nextra: true", "--help"] }),
    ],
  });

  expect(commands(text)).toEqual([
    addSoap[0],
    "lando app:config:set 'services.queue-runner.extensions[+]' ldap",
  ]);
  expect(
    text
      .split("\n")
      .slice(1)
      .every((line) => line.startsWith("# ")),
  ).toBe(true);
  expect(Bun.YAML.parse(text)).toEqual({ name: "demo" });
});

test("shows required names across statuses but appends only declared missing names", () => {
  const text = renderTranslateDiagnostics([
    review("api", {
      phpVersion: "8.6",
      unavailable: ["imap", "oauth"],
      projectRequires: ["redis", "soap", "ldap", "imap", "oauth"],
    }),
  ]);

  expect(text).toContain("build.artifact");
  expect(text).toMatch(/\bimap\b.*Lando 3/u);
  expect(text.match(/ext-\w+/gu)?.sort()).toEqual([
    "ext-imap",
    "ext-ldap",
    "ext-oauth",
    "ext-redis",
    "ext-soap",
  ]);
  expect(commands(text).toSorted()).toEqual([
    "lando app:config:set 'services.api.extensions[+]' ldap",
    "lando app:config:set 'services.api.extensions[+]' soap",
  ]);
});

test.each([preview, write])(
  "$mode keeps missing extensions visible without suggesting unrelated appends",
  (result) => {
    const text = renderConfigTranslateResult({
      ...result,
      diagnostics: [review("appserver", { projectRequires: ["redis", "oauth"] })],
    });

    expect(commands(text)).toEqual([]);
    expect(text).toMatch(/lando app:config\b(?!:)/u);
    for (const name of ["apcu", "ldap", "soap", "ext-redis", "ext-oauth"]) expect(text).toContain(name);
  },
);

test("a project requirement with uncertain selection needs inspection, not an append", () => {
  const { appendSelector: _selector, ...manual } = web.compatibility;
  const text = renderTranslateDiagnostics([
    { ...web, compatibility: { ...manual, missing: ["ldap"], uncertain: ["soap"] } },
  ]);
  expect(text).toContain("ext-soap");
  expect(text).toMatch(/lando app:config\b(?!:)/u);
  expect(commands(text)).toEqual([]);
});

test("human grouping leaves the original JSON service diagnostics and list order intact", async () => {
  const input = {
    ...preview,
    diagnostics: [
      review("api", { projectRequires }),
      review("jobs", { projectRequires, missing: ["soap", "apcu", "ldap"] }),
    ],
  };
  const before = structuredClone(input.diagnostics);
  const io = createBufferedRendererIO();
  renderConfigTranslateResult(input);
  await runWithRendererHandling(Effect.succeed(input), {
    runtime: Layer.empty,
    rendererMode: "plain",
    resultFormat: "json",
    command: "app:config:translate",
    resultSchema: AppConfigTranslateResultSchema,
    io,
    render: (result) => renderConfigTranslateResult(result),
    formatError: ({ error }) => String(error),
    setExitCode: () => {},
  });
  const { result } = Schema.decodeUnknownSync(Schema.Struct({ result: AppConfigTranslateResultSchema }))(
    JSON.parse(io.stdout()),
  );
  if (result.mode !== "preview") throw new Error("Expected preview");
  expect(result.diagnostics).toEqual(before);
  expect(input.diagnostics).toEqual(before);
});
