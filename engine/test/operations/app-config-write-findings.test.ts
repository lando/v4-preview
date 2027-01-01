import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService, PluginRegistry, type StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { bundledPluginModules } from "../../src/composition.ts";
import { appConfigEdit, appConfigSet, appConfigUnset } from "../../src/operations/app-config-write.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import { captureCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { layer as processRunnerLayer } from "../../src/services/process-runner.ts";

const LINT_CODE = "LANDO_CONFIG_LINT_FINDINGS";
const bundled = Plugins.layerWith({ app: false, user: false }, bundledPluginModules());
const registryListing = (list: PluginRegistry["Service"]["list"]) =>
  Layer.effect(
    PluginRegistry,
    Effect.map(PluginRegistry, (registry) => PluginRegistry.of({ ...registry, list })),
  ).pipe(Layer.provide(bundled));

let root = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-write-findings-")));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const file = () => Bun.file(join(root, ".lando.yml"));
const seed = (services: string) => Bun.write(file(), `name: findings\nservices:\n${services}`);
const warned = <A, E>(
  write: Effect.Effect<A, E, StateStore | PathsService | PrivateFileAccessService>,
  registry: Layer.Layer<PluginRegistry> = bundled,
) =>
  captureCommandWarnings(write).pipe(
    Effect.provide(registry),
    Effect.provide(Events.layerRuntime),
    Effect.provide(makeTestStateStore().layer),
    Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, ".state") })),
    Effect.provide(PrivateFileAccessService.layer),
  );
const set = async (key: string, value: string, dryRun = false) =>
  (await Effect.runPromise(warned(appConfigSet({ cwd: root, key, value, dryRun })))).warnings;
const unset = async (key: string) =>
  (await Effect.runPromise(warned(appConfigUnset({ cwd: root, key })))).warnings;
const edit = async (content: string) =>
  (
    await Effect.runPromise(
      warned(appConfigEdit({ cwd: root, editorRunner: async () => ({ kind: "edited", content }) })),
    )
  ).warnings;

const php = "  app:\n    type: php:8.3\n    xdebug: debug\n";
const mode = 'services.app.ini["xdebug.mode"]';
const refusedMode = { path: ["services", "app", "ini", "xdebug.mode"], reason: "settings.managed-key" };
const lowPost = "  other:\n    type: php:8.3\n    ini:\n      upload_max_filesize: 256M\n";

test("a value the service type refuses is saved and reported with its fix", async () => {
  await seed(php);
  const warnings = await set(mode, "develop");
  expect(warnings).toEqual([
    expect.objectContaining({
      code: LINT_CODE,
      message: expect.stringContaining("the app won't start"),
      context: { file: join(root, ".lando.yml"), severity: "error", total: "1" },
      issues: [
        expect.objectContaining({
          ...refusedMode,
          message: expect.stringContaining("ini sets xdebug.mode"),
          suggestion: expect.stringContaining("Choose the mode with xdebug:"),
        }),
      ],
    }),
  ]);
  expect(await file().text()).toContain("xdebug.mode: develop");
});

test("a saved file-sourced service type is not disclosed by lint findings", async () => {
  await seed(php);
  const { value, warnings } = await Effect.runPromise(
    warned(
      appConfigSet({
        cwd: root,
        key: "services.app.type",
        value: "quiet-canary",
        redactValue: true,
      }),
    ),
  );
  expect(value).toMatchObject({ changed: true });
  expect(value).not.toHaveProperty("value");
  expect(warnings).toMatchObject([{ code: LINT_CODE, context: { severity: "error" } }]);
  expect(JSON.stringify(warnings)).not.toContain("quiet-canary");
  expect(Bun.YAML.parse(await file().text())).toHaveProperty("services.app.type", "quiet-canary");
});

test.each([
  { entry: "imgae: invalid", path: ["services", "web", "imgae"], repair: "image" },
  {
    entry: "depends_on: [{service: web}]",
    path: ["services", "web", "depends_on", 0],
    repair: "depends_on",
  },
])("a file-sourced preview retains independent repair advice for $entry", async ({ entry, path, repair }) => {
  const original = `name: findings\nservices:\n  web:\n    type: node:22\n    ${entry}\n`;
  await Bun.write(file(), original);
  const options = { cwd: root, key: "x-other", value: "private-canary", dryRun: true };
  const positional = await Effect.runPromise(warned(appConfigSet(options)));
  const { warnings } = await Effect.runPromise(warned(appConfigSet({ ...options, redactValue: true })));
  expect(positional.warnings).toMatchObject([
    {
      code: "LANDO_CONFIG_PREEXISTING_ISSUES",
      issues: [{ path, suggestion: expect.stringContaining(repair) }],
    },
  ]);
  expect(warnings).toEqual(positional.warnings);
  expect(JSON.stringify(warnings)).not.toContain("private-canary");
  expect(await file().text()).toBe(original);
});

test.each([
  { mode: "write", stored: "report", dryRun: false, redactValue: true, changed: true },
  { mode: "preview", stored: "report", dryRun: true, redactValue: true, changed: true },
  { mode: "no-op", stored: "newcanary", dryRun: false, redactValue: true, changed: false },
  { mode: "dry no-op", stored: "newcanary", dryRun: true, redactValue: true, changed: false },
  { mode: "positional", stored: "report", dryRun: false, redactValue: false, changed: true },
])(
  "a $mode schedule rename reports pre-existing cron issues at a safe path",
  async ({ stored, dryRun, redactValue, changed }) => {
    await seed(`  web:
    type: node:22
    port: 3000
    schedule:
      - name: backup
        every: "@hourly"
        run: echo backup
      - name: ${stored}
        every: invalid
        run: echo report
`);
    const { value, warnings } = await Effect.runPromise(
      warned(
        appConfigSet({
          cwd: root,
          key: "services.web.schedule[1].name",
          value: "newcanary",
          dryRun,
          redactValue,
        }),
      ),
    );
    const warning = warnings.find(({ code }) => code === "LANDO_CONFIG_PREEXISTING_ISSUES");
    const path = ["services", "web", "schedule", 1, "every"];
    expect(value.changed).toBe(changed);
    expect(warning).toMatchObject({
      issues: [
        {
          path,
          source: { file: file().name, layer: "canonical", path },
          kind: "value",
          suggestion: expect.stringContaining(
            redactValue ? "services.web.schedule[1].every" : "services.web.schedule[name=newcanary].every",
          ),
        },
      ],
    });
    if (redactValue) expect(JSON.stringify(warning)).not.toContain("newcanary");
  },
);

test.each([false, true])("safe paths keep lint warnings scoped (file=%s)", async (redactValue) => {
  await Bun.write(
    file(),
    `name: findings\nx-ini: &defaults\n  memory_limit: 128M\nservices:\n${php}    ini:\n      <<: *defaults\n      upload_max_filesize: 256M\n`,
  );
  const { value, warnings } = await Effect.runPromise(
    warned(
      appConfigSet({
        cwd: root,
        key: "x-ini",
        value: "{memory_limit: 256M}",
        type: "yaml",
        redactValue,
      }),
    ),
  );
  expect(value.affectedPaths).toEqual(["x-ini", "services.app.ini"]);
  expect(warnings).toEqual([]);
});

test("errors anywhere are reported, warnings only at or under the change", async () => {
  await seed(`${php}    ini:\n      xdebug.mode: develop\n${lowPost}`);
  expect(await set("services.app.environment.A", "b")).toMatchObject([
    { context: { severity: "error" }, issues: [refusedMode] },
  ]);

  await seed(`${php}${lowPost}`);
  expect(await set("services.app.environment.A", "b")).toEqual([]);
  expect(await set("services.other.ini.upload_max_filesize", "512M")).toMatchObject([
    {
      code: LINT_CODE,
      message: "Saved. Config lint has 1 warning about what you changed.",
      context: { severity: "warning", total: "1" },
      issues: [{ path: ["services", "other", "ini", "upload_max_filesize"] }],
    },
  ]);
});

test("a write that breaks another service reports that service", async () => {
  await seed("  app:\n    type: php:8.3\n  worker:\n    type: nginx\n    depends_on: [app]\n");
  const [warning] = await unset("services.app");
  expect(warning).toMatchObject({ code: LINT_CODE, context: { severity: "error" } });
  expect(warning?.issues?.some(({ path }) => path[1] === "worker")).toBe(true);
});

test("a finding inside the edited variant counts as at the change", async () => {
  await Bun.write(
    file(),
    "name: findings\nvariants:\n  - when: true\n    config:\n      services:\n        app:\n          type: php:8.3\n",
  );
  const warnings = await set("services.app.ini.upload_max_filesize", "256M");
  expect(warnings.map(({ code }) => code)).toEqual(["LANDO_CONFIG_VARIANT_TARGET", LINT_CODE]);
  expect(warnings[1]).toMatchObject({ context: { severity: "warning" } });
});

test("an issue the pre-existing warning named is not repeated", async () => {
  await seed(`${php}    brokenKey: true\n`);
  const warnings = await set("services.app.environment.A", "b");
  expect(warnings).toMatchObject([
    { code: "LANDO_CONFIG_PREEXISTING_ISSUES", issues: [{ path: ["services", "app", "brokenKey"] }] },
  ]);
});

test("the same problem at the same key in two files is two findings", async () => {
  await seed(php);
  const base = join(root, ".lando.base.yml");
  await Bun.write(base, "services:\n  app:\n    environment:\n      API_TOKEN: base-literal-9f3c\n");
  const warnings = await set("services.app.environment.API_TOKEN", "app-literal-71be");
  expect(warnings).toMatchObject([{ code: LINT_CODE, context: { severity: "warning", total: "2" } }]);
  expect(warnings[0]?.issues?.map(({ source }) => source && "file" in source && source.file).sort()).toEqual([
    base,
    join(root, ".lando.yml"),
  ]);
});

test("a multi-step edit saves its invalid middle state and ends without a finding", async () => {
  await seed("  app:\n    type: php:8.3\n    ini:\n      memory_limit: 1G\n");
  expect(await set("services.app.type", "nginx")).toMatchObject([
    { code: LINT_CODE, issues: [{ path: ["services", "app", "ini"] }] },
  ]);
  expect(await unset("services.app.ini")).toEqual([]);
  expect(Bun.YAML.parse(await file().text())).toEqual({
    name: "findings",
    services: { app: { type: "nginx" } },
  });
});

test("many errors are capped, with the changed key first", async () => {
  const other = (name: string) => `  ${name}:\n    type: nginx\n    ini:\n      memory_limit: 1G\n`;
  await seed(`${["a", "b", "c", "d", "e", "f"].map(other).join("")}${php}`);
  const [warning] = await set(mode, "develop");
  expect(warning).toMatchObject({
    context: { total: "7" },
    remediation: "Showing 5 of 7. Run `lando app:config:lint` to see them all.",
  });
  expect(warning?.issues).toHaveLength(5);
  expect(warning?.issues?.[0]).toMatchObject(refusedMode);
});

test("a dry run and an unchanged write report nothing", async () => {
  await seed(`${php}    ini:\n      xdebug.mode: develop\n`);
  expect(await set(mode, "debug", true)).toEqual([]);
  expect(await set(mode, "develop")).toEqual([]);
});

const trackedLocalFile = async (content: string, name = ".lando.local.yml") => {
  const file = join(root, name);
  await Bun.write(file, content);
  for (const args of [
    ["init", "--quiet"],
    ["add", "--force", "--", name],
  ]) {
    const git = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    if (git.exitCode !== 0) throw new Error(git.stderr.toString());
  }
  return file;
};

const gitWarnings = async (options: Parameters<typeof appConfigSet>[0]) =>
  (await Effect.runPromise(warned(appConfigSet(options)).pipe(Effect.provide(processRunnerLayer)))).warnings;

const trackedCredential = "services:\n  app:\n    environment:\n      API_TOKEN: canary-1234\n";
const credentialKey = "services.app.environment.API_TOKEN";
const phpWithEnvironment = `${php}    environment:\n      A: before\n`;

for (const { name, sourceFile, layer, local } of [
  {
    name: "a credential finding in a local include follows the changed key",
    sourceFile: "extras.yml",
    layer: "local",
    local: false,
  },
  {
    name: "a canonical write reports a tracked local credential that shadows the changed key",
    sourceFile: ".lando.local.yml",
    layer: "local",
    local: false,
  },
  {
    name: "a local write reports a tracked user credential that shadows the changed key",
    sourceFile: ".lando.user.yml",
    layer: "user",
    local: true,
  },
] as const) {
  test.skipIf(!Bun.which("git"))(name, async () => {
    await seed(phpWithEnvironment);
    if (sourceFile === "extras.yml") {
      await Bun.write(join(root, ".lando.local.yml"), "includes:\n  - ./extras.yml\n");
    }
    if (local) {
      await Bun.write(join(root, ".gitignore"), ".lando.local.yml\n");
      await Bun.write(
        join(root, ".lando.local.yml"),
        "services:\n  app:\n    environment:\n      A: local\n",
      );
    }
    const file = await trackedLocalFile(trackedCredential, sourceFile);
    const warnings = await gitWarnings({
      cwd: root,
      key: credentialKey,
      value: "${secret:API_TOKEN}",
      local,
    });
    expect(warnings).toMatchObject([
      {
        code: LINT_CODE,
        context: { severity: "warning", total: "1" },
        issues: [
          {
            rule: "env.committed-secret-literal",
            reason: "local-file-tracked",
            path: ["services", "app", "environment", "API_TOKEN"],
            source: { file, layer },
          },
        ],
      },
    ]);
  });
}

test.skipIf(!Bun.which("git"))(
  "saving a tracked local file warns even without a credential finding",
  async () => {
    await seed(php);
    const file = await trackedLocalFile("name: local\n");
    const warnings = await gitWarnings({ cwd: root, key: "name", value: "updated", local: true });
    expect(warnings).toMatchObject([
      {
        code: LINT_CODE,
        context: { file, severity: "warning", total: "1" },
        issues: [{ rule: "landofile.local-override-git", reason: "local-file-tracked", source: { file } }],
      },
    ]);
  },
);

test.skipIf(!Bun.which("git"))(
  "the combined Git finding on an untouched credential survives the saved warning cap",
  async () => {
    await seed(php);
    const file = await trackedLocalFile(trackedCredential);
    const warnings = await gitWarnings({
      cwd: root,
      key: "services.app.labels",
      value: "A: $NAME\nB: $NAME\nC: $NAME\nD: $NAME\nE: $NAME\nF: $NAME",
      type: "yaml",
      local: true,
    });
    const [warning] = warnings;
    expect(warning).toMatchObject({
      code: LINT_CODE,
      context: { file, severity: "warning", total: "7" },
    });
    expect(warning?.issues).toHaveLength(5);
    expect(warning?.issues?.[0]).toMatchObject({
      rule: "env.committed-secret-literal",
      reason: "local-file-tracked",
      path: ["services", "app", "environment", "API_TOKEN"],
      source: { file },
    });
  },
);

test.skipIf(!Bun.which("git"))(
  "unrelated canonical writes, dry runs, and unchanged writes do not surface tracking warnings",
  async () => {
    await seed(phpWithEnvironment);
    await trackedLocalFile(trackedCredential);
    const options = { cwd: root, key: credentialKey, value: "canary-1234" };
    expect(await gitWarnings({ ...options, local: true })).toEqual([]);
    expect(await gitWarnings({ ...options, value: "new-value", local: true, dryRun: true })).toEqual([]);
    expect(await gitWarnings({ cwd: root, key: "services.app.environment.A", value: "b" })).toEqual([]);
  },
);

test("a saved editor buffer reports errors and warnings about the lines it changed", async () => {
  await seed(`${php}${lowPost}`);
  const buffer = `${await file().text()}primary: app\n`;
  expect(await edit(buffer)).toEqual([]);
  expect(await edit(buffer.replace("256M", "512M"))).toMatchObject([{ context: { severity: "warning" } }]);
  expect(
    await edit(
      buffer.replace("256M", "512M").replace("debug\n", "debug\n    ini:\n      xdebug.mode: develop\n"),
    ),
  ).toMatchObject([{ context: { severity: "error" }, issues: [refusedMode] }]);
});

test("an edit that repairs a file that did not parse reports warnings anywhere in it", async () => {
  await seed(`${lowPost}  broken: [\n`);
  expect(await edit(`name: findings\nservices:\n${lowPost}`)).toMatchObject([
    {
      code: LINT_CODE,
      context: { severity: "warning", total: "1" },
      issues: [{ path: ["services", "other", "ini", "upload_max_filesize"] }],
    },
  ]);
});

test("a lint that crashes leaves the write successful and silent", async () => {
  await seed(php);
  const { value, warnings } = await Effect.runPromise(
    warned(
      appConfigSet({ cwd: root, key: mode, value: "develop" }),
      registryListing(Effect.die(new Error("registry crashed"))),
    ),
  );
  expect(value.changed).toBe(true);
  expect(warnings).toEqual([]);
  expect(await file().text()).toContain("xdebug.mode: develop");
});

test("a lint that never finishes is abandoned", async () => {
  await seed(php);
  const { value, warnings } = await Effect.runPromise(
    Effect.gen(function* () {
      const linting = yield* Deferred.make<void>();
      const hung = registryListing(Deferred.succeed(linting, undefined).pipe(Effect.andThen(Effect.never)));
      const write = yield* Effect.forkChild(
        warned(appConfigSet({ cwd: root, key: mode, value: "develop" }), hung),
      );
      yield* Deferred.await(linting);
      yield* TestClock.adjust("5 seconds");
      return yield* Fiber.join(write);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(value.changed).toBe(true);
  expect(warnings).toEqual([]);
});
