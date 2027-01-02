import { expect, test } from "bun:test";
import { LandofileShape, validationIssuesFromCause } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { describeConfigKey } from "../../src/config-write/key-schema.ts";
import { landofileSyntax, runSetVerb } from "../../src/config-write/verbs.ts";
import { ConfigResultSchema, describeConfig } from "../../src/operations/config.ts";

test("describes a host config key without config sources or services", async () => {
  const result = await Effect.runPromise(describeConfig({ key: "router.httpPort", format: "json" }));
  expect(Schema.decodeUnknownSync(ConfigResultSchema)(result)).toMatchObject({
    subcommand: "describe",
    key: "router.httpPort",
    format: "json",
    summary: "an integer from 1 to 65535",
    schema: { type: "integer", minimum: 1, maximum: 65535 },
  });
});

test("host list descriptions preserve CLI value-file guidance in the result schema", async () => {
  const result = await Effect.runPromise(describeConfig({ key: "notify.commands", format: "json" }));
  expect(Schema.decodeUnknownSync(ConfigResultSchema)(result)).toMatchObject({
    description: expect.stringMatching(/CLI.*--value-file <path> --type yaml.*`-`/),
    schema: { type: "array", items: { type: "string" } },
  });
  expect(result.description).not.toContain("--type string");
});

test.each([
  ["app", "services.web.build.args.KEY"],
  ["installation", "router.httpPort"],
  ["installation", "hostEvents"],
  ["installation", "hostEvents.post-start"],
  ["global", undefined],
] as const)("does not teach CLI set flags for %s describe %s", async (kind, key) => {
  const result = await Effect.runPromise(describeConfigKey(kind, key));
  expect(result.description ?? "").not.toMatch(/--type|--value-file/);
});

test.each([undefined, ""])("lists root children for key %j", async (key) => {
  const result = await Effect.runPromise(describeConfigKey("installation", key));
  expect(result.key).toBe("");
  expect(result.keys?.find((child) => child.key === "router")).toMatchObject({ summary: "a mapping" });
});

test("unknown key errors identify the document, siblings, suggestion, and parent command", async () => {
  const result = await Effect.runPromise(
    describeConfigKey("installation", "router.httpPor").pipe(Effect.result),
  );
  expect(Result.isFailure(result) ? result.failure : undefined).toMatchObject({
    _tag: "ConfigKeyNotFoundError",
    key: "router.httpPor",
    document: "config.yml",
    validKeys: expect.arrayContaining(["httpPort", "httpsPort"]),
    suggestion: 'Did you mean "httpPort"?',
    remediation: "Run `lando config describe router` to list the valid keys under router.",
  });
});

test("an unknown intermediate key points at the deepest key that resolved", async () => {
  const result = await Effect.runPromise(
    describeConfigKey("global", "services.web.porst.target").pipe(Effect.result),
  );
  expect(Result.isFailure(result) ? result.failure : undefined).toMatchObject({
    _tag: "ConfigKeyNotFoundError",
    suggestion: 'Did you mean "port"?',
    remediation: "Run `lando global:config describe services.web` to list the valid keys under services.web.",
  });
});

test("malformed paths use the shared config path failure", async () => {
  const result = await Effect.runPromise(describeConfigKey("app", "services..type").pipe(Effect.result));
  expect(Result.isFailure(result) ? result.failure : undefined).toMatchObject({
    _tag: "LandofileWriteValidationError",
    path: "services..type",
    file: "Landofile",
  });
});

test("an entry selected by a field describes an item of its list, named as selected", async () => {
  const [selected, indexed] = await Promise.all([
    Effect.runPromise(describeConfigKey("app", "services.web.schedule[name=report]")),
    Effect.runPromise(describeConfigKey("app", "services.web.schedule[0]")),
  ]);
  expect(selected).toEqual({
    ...indexed,
    key: "services.web.schedule[name=report]",
    keys: (indexed.keys ?? []).map((child) => ({
      ...child,
      key: child.key.replace("services.web.schedule[0]", "services.web.schedule[name=report]"),
    })),
  });
  expect(selected.keys?.map((child) => child.key)).toContain("services.web.schedule[name=report].every");
  expect(selected.description).toContain("--value-file <path>");
});

test.each([
  ["services.web.environment.NOTE", true],
  ["services.web.labels.NOTE", true],
  ['services.web.ini["display_errors"]', true],
  ["services.web.dotenv.values.DEBUG", true],
  ["toolingDefaults.env.NOTE", true],
  ["tooling.task.env.NOTE", true],
  ["tooling.task.cmds[0].env.NOTE", true],
  ["tooling.task.vars.token.env.NOTE", true],
  ["events.post-start[0].env.NOTE", true],
  ["variants[0].config.services.web.environment.NOTE", true],
  ["variants[0].config.events.post-start[0].env.NOTE", true],
  ["services.web.environment[0]", false],
  ["services.web.build.args.KEY", false],
  ["services.web.xhprof", false],
  ["services.web.xdebug", false],
  ["services.web.dbClient", false],
  ["services.web.composer", false],
  ["services.web.read_only", false],
  ["services.web.privileged", false],
] as const)("only teaches --type string for literal-data entries: %s", async (key, textHint) => {
  const result = await Effect.runPromise(describeConfigKey("app", key));
  const description = result.description ?? "";
  expect(description.includes("--type string")).toBe(textHint);
  if (key === "services.web.composer") expect(description).toContain("--value-file <path> --type yaml");
});

test.each([
  { type: "string", raw: "name: private-marker\nevery: '@hourly'\nrun: echo hi", advice: true },
  { type: undefined, raw: "17", advice: true },
  { type: "yaml", raw: "true", advice: true },
  { type: "yaml", raw: "name: report\nevery: '@hourly'\nrun: [[private-marker]]", advice: false },
] as const)("checks shape for a scalar mismatch, not for a rejected child: %j", async (entry) => {
  const key = "services.web.schedule[0]";
  const file = "/app/.lando.yml";
  const path = ["services", "web", "schedule", 0];
  const result = await Effect.runPromise(
    runSetVerb({
      file,
      configCommand: "lando app:config",
      schema: "LandofileShape",
      syntax: landofileSyntax(file),
      readText: Effect.succeed("name: app\nservices:\n  web:\n    type: php\n"),
      writeText: () => Effect.void,
      decode: (input) =>
        Schema.decodeUnknownResult(LandofileShape)(input).pipe(
          Result.mapError((cause) => validationIssuesFromCause(cause, { input })),
        ),
      key,
      raw: entry.raw,
      type: entry.type,
      dryRun: true,
      redactValue: true,
    }).pipe(Effect.result),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "LandofileWriteValidationError",
      issues: expect.arrayContaining([expect.objectContaining({ path })]),
    },
  });
  if (Result.isFailure(result)) {
    expect(result.failure.remediation.includes("--type yaml")).toBe(entry.advice);
    expect(JSON.stringify(result.failure)).not.toContain("private-marker");
  }
});

test("host result decoding cannot accept an incomplete describe as a view", () => {
  expect(() =>
    Schema.decodeUnknownSync(ConfigResultSchema)({ subcommand: "describe", format: "json", key: "router" }),
  ).toThrow();
});
