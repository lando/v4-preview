import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { GlobalConfig, PluginManifest, PluginName } from "@lando/sdk/schema";
import {
  ConfigService,
  PathsService,
  PluginRegistry,
  type ServiceType,
  StateStore,
} from "@lando/sdk/services";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Layer, Schema } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";

const serviceType: ServiceType = {
  id: "shadowed-tooling-test",
  name: "shadowed-tooling-test",
  base: "l337",
  schema: Schema.Unknown,
  resolve: (input) =>
    Effect.succeed({
      base: "l337" as const,
      normalizedConfig: input.service,
      features: [],
      tooling: {
        logs: { cmd: "echo service-logs", service: ":host" },
        poweroff: { cmd: "echo service-poweroff", service: ":host" },
      },
    }),
};

const registryLayer = Layer.effect(
  PluginRegistry,
  Effect.map(PluginRegistry, (registry) =>
    PluginRegistry.of({
      ...registry,
      list: Effect.succeed([
        Schema.decodeUnknownSync(PluginManifest)({
          name: PluginName.make("@lando/shadowed-tooling-test"),
          version: "1.0.0",
          api: 4,
          contributes: {
            serviceTypes: [serviceType.id],
            commands: [{ id: "fixture:export", summary: "Export fixture data." }],
          },
        }),
      ]),
      loadServiceType: (id) =>
        id === serviceType.id ? Effect.succeed(serviceType) : registry.loadServiceType(id),
    }),
  ),
).pipe(Layer.provide(PluginRegistryLayer.layer));

/** Global config holding only `commandAliases`, the layer every app's policy merges over. */
const globalConfig = (commandAliases: GlobalConfig["commandAliases"]) => {
  const load = Effect.succeed(Schema.decodeUnknownSync(GlobalConfig)({ commandAliases }));
  return Layer.succeed(
    ConfigService,
    ConfigService.of({
      load,
      get: <K extends keyof GlobalConfig>(key: K) =>
        Effect.map(load, (config): GlobalConfig[K] => config[key]),
    }),
  );
};

const lint = async (landofile: string, global?: GlobalConfig["commandAliases"]) => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-tooling-shadow-"));
  try {
    await writeFile(join(root, ".lando.yml"), landofile);
    const layers = global === undefined ? registryLayer : Layer.merge(registryLayer, globalConfig(global));
    const result = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(layers)));
    const shadowFindings = result.violations.filter(({ rule }) => rule !== "landofile.host-access");
    return { root, result: { ...result, violations: shadowFindings } };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const task = (name: string) => `tooling:\n  ${name}:\n    cmd: echo ${name}\n    service: ':host'\n`;

test.each([
  {
    label: "a task whose app: id a built-in owns",
    name: "info",
    policy: "",
    reason: "built-in-command-id",
    command: "app:info",
    aliasFixes: false,
  },
  {
    label: "a task containing a colon whose name a built-in owns",
    name: "apps:list",
    policy: "",
    reason: "built-in-command-name",
    command: "apps:list",
    aliasFixes: false,
  },
  {
    label: "a namespaced task whose app: id a built-in owns",
    name: "config:lint",
    policy: "",
    reason: "built-in-command-id",
    command: "app:config:lint",
    aliasFixes: false,
  },
  {
    label: "aliases switched off, which still leave the built-in id",
    name: "info",
    policy: "commandAliases:\n  enabled: false\n",
    reason: "built-in-command-id",
    command: "app:info",
    aliasFixes: false,
  },
  {
    label: "a task a built-in alias shadows",
    name: "poweroff",
    policy: "",
    reason: "built-in-alias",
    command: "apps:poweroff",
    aliasFixes: true,
  },
])("warns at the task's tooling entry for $label", async ({ name, policy, reason, command, aliasFixes }) => {
  // When
  const { root, result } = await lint(`name: shadow\n${task(name)}${policy}`);
  // Then
  expect(result.valid).toBe(true);
  expect(result.violations).toEqual([
    expect.objectContaining({
      rule: "landofile.tooling",
      reason,
      severity: "warning",
      path: ["tooling", name],
      line: 3,
      column: 3,
      source: expect.objectContaining({ file: join(root, ".lando.yml"), layer: "canonical" }),
    }),
  ]);
  const [finding] = result.violations;
  expect(finding?.message).toContain(command);
  expect(finding?.suggestion?.includes("commandAliases.excludes")).toBe(aliasFixes);
  expect(finding?.suggestion?.includes("commandAliases.custom")).toBe(aliasFixes);
});

test.each([
  { label: "the alias is disabled", policy: "  excludes: [poweroff]\n" },
  { label: "aliases are off", policy: "  enabled: false\n" },
  { label: "the name maps to the task", policy: "  custom:\n    poweroff: app:poweroff\n" },
])("does not warn when $label", async ({ policy }) => {
  // When
  const { result } = await lint(`name: shadow\n${task("poweroff")}commandAliases:\n${policy}`);
  // Then
  expect(result).toMatchObject({ valid: true, violations: [] });
});

test.each([
  { label: "a global disabled entry", global: { excludes: ["poweroff"] } },
  { label: "global aliases switched off", global: { enabled: false } },
])("does not warn for a task a built-in alias would take when $label frees the name", async ({ global }) => {
  // When
  const { result } = await lint(`name: shadow\n${task("poweroff")}`, global);
  // Then
  expect(result).toMatchObject({ valid: true, violations: [] });
});

test("warns again when the app's own disabled list replaces the global one", async () => {
  // When
  const { result } = await lint(`name: shadow\n${task("poweroff")}commandAliases:\n  excludes: []\n`, {
    excludes: ["poweroff"],
  });
  // Then
  expect(result.violations).toEqual([
    expect.objectContaining({ reason: "built-in-alias", path: ["tooling", "poweroff"] }),
  ]);
});

test("warns for a task whose bare name a global custom binding takes", async () => {
  // When
  const { result } = await lint(`name: shadow\n${task("ship")}`, { custom: { ship: "meta:version" } });
  // Then the task loses its bare name to the binding and keeps its app: id
  expect(result.valid).toBe(true);
  expect(result.violations).toEqual([
    expect.objectContaining({
      rule: "landofile.tooling",
      reason: "custom-alias",
      severity: "warning",
      path: ["tooling", "ship"],
    }),
  ]);
  expect(result.violations[0]?.message).toContain("meta:version");
});

test("does not warn for a task no built-in claims", async () => {
  // When
  const { result } = await lint(`name: shadow\n${task("lint")}`);
  // Then
  expect(result).toMatchObject({ valid: true, violations: [] });
});

test.each([
  { name: "logs", reason: "built-in-command-id", aliasFixes: false },
  { name: "poweroff", reason: "built-in-alias", aliasFixes: true },
])(
  "points a service type's $reason shadow at its type and drops it through tooling",
  async ({ name, reason, aliasFixes }) => {
    // When
    const { root, result } = await lint(
      `name: shadow\nservices:\n  web:\n    type: ${serviceType.id}\n    image: alpine:3.22\n    home: false\n`,
    );
    // Then
    const finding = result.violations.find(({ path }) => path[1] === name);
    expect(finding).toEqual(
      expect.objectContaining({
        rule: "landofile.tooling",
        reason,
        severity: "warning",
        path: ["tooling", name],
        source: expect.objectContaining({
          file: join(root, ".lando.yml"),
          path: ["services", "web", "type"],
        }),
      }),
    );
    expect(finding?.suggestion).toStartWith(`Set tooling.${name}: false to drop service type`);
    expect(finding?.suggestion?.includes("commandAliases.excludes")).toBe(aliasFixes);
  },
);

test.each([
  { name: "apps:list", reason: "built-in-command-name", policy: "", command: "apps:list" },
  { name: "help", reason: "reserved-token", policy: "", command: "help" },
  { name: "-v", reason: "reserved-token", policy: "", command: "meta:version" },
  { name: "--version", reason: "reserved-token", policy: "", command: "meta:version" },
  { name: "global", reason: "namespace-head", policy: "", command: "global" },
  { name: "sources", reason: "namespace-head", policy: "", command: "sources" },
  { name: "fixture:export", reason: "plugin-command-id", policy: "", command: "fixture:export" },
  {
    name: "hello",
    reason: "custom-alias",
    policy: "commandAliases:\n  custom:\n    hello: app:other\n",
    command: "app:other",
  },
])("warns that $name loses its bare name ($reason) and still runs as app:$name", async (row) => {
  // When
  const { result } = await lint(
    `name: shadow\n${task(JSON.stringify(row.name))}  other:\n    cmd: echo other\n    service: ':host'\n${row.policy}`,
  );
  // Then
  expect(result.valid).toBe(true);
  expect(result.violations).toEqual([
    expect.objectContaining({
      rule: "landofile.tooling",
      reason: row.reason,
      path: ["tooling", row.name],
      line: 3,
      column: 3,
    }),
  ]);
  const [finding] = result.violations;
  expect(finding?.message).toContain(`lando app:${row.name}`);
  expect(finding?.message).toContain(row.command);
  // Only a custom binding is the app's own to change.
  expect(finding?.suggestion?.includes("commandAliases.custom")).toBe(row.reason === "custom-alias");
});

test.each([
  { label: "built-in alias", policy: "  excludes: [version]\n", name: "version" },
  { label: "task's own name", policy: "  excludes: [lint]\n", name: "lint" },
])("does not warn when the app disables the $label", async ({ policy, name }) => {
  // When
  const { result } = await lint(`name: shadow\n${task(name)}commandAliases:\n${policy}`);
  // Then
  expect(result).toMatchObject({ valid: true, violations: [] });
});

test.each([true, false])(
  "an include task with internal=%s warns only when it is public",
  async (internal) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "lando-lint-tooling-shadow-include-"));
    try {
      await writeFile(
        join(root, ".lando.yml"),
        `name: shadow\nincludes:\n  - source: ./tasks.yml\n    kind: tooling\n    namespace: share\n    internal: ${internal}\n`,
      );
      await writeFile(
        join(root, "tasks.yml"),
        "tooling:\n  list:\n    cmd: echo list\n    service: ':host'\n",
      );
      const layers = Layer.mergeAll(
        PluginRegistryLayer.layer,
        Layer.succeed(PathsService, makeLandoPaths({ userCacheRoot: join(root, "cache") })),
        Layer.succeed(
          StateStore,
          makeStateStore({
            privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
          }),
        ),
      );
      // When
      const result = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(layers)));
      // Then
      const approval = {
        rule: "landofile.host-access" as const,
        reason: "tooling-command",
        path: ["tooling", "share:list", "cmd"],
      };
      expect(result.violations.map(({ rule, reason, path }) => ({ rule, reason, path }))).toEqual(
        internal
          ? [approval]
          : [
              approval,
              { rule: "landofile.tooling", reason: "built-in-command-id", path: ["tooling", "share:list"] },
            ],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
