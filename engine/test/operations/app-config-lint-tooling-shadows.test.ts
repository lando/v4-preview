import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PluginManifest, PluginName } from "@lando/sdk/schema";
import { PathsService, PluginRegistry, type ServiceType, StateStore } from "@lando/sdk/services";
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
          contributes: { serviceTypes: [serviceType.id] },
        }),
      ]),
      loadServiceType: (id) =>
        id === serviceType.id ? Effect.succeed(serviceType) : registry.loadServiceType(id),
    }),
  ),
).pipe(Layer.provide(PluginRegistryLayer.layer));

const lint = async (landofile: string) => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-tooling-shadow-"));
  try {
    await writeFile(join(root, ".lando.yml"), landofile);
    const result = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(registryLayer)));
    return { root, result };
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
    label: "a namespaced task whose app: id a built-in owns",
    name: "config:lint",
    policy: "",
    reason: "built-in-command-id",
    command: "app:config:lint",
    aliasFixes: false,
  },
  {
    label: "a disabled alias that still leaves the built-in id",
    name: "info",
    policy: "commandAliases:\n  disabled: [info]\n",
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
  expect(finding?.suggestion?.includes("commandAliases.disabled")).toBe(aliasFixes);
  expect(finding?.suggestion?.includes("commandAliases.custom")).toBe(aliasFixes);
});

test.each([
  { label: "the alias is disabled", policy: "  disabled: [poweroff]\n" },
  { label: "aliases are off", policy: "  enabled: false\n" },
  { label: "the name maps to the task", policy: "  custom:\n    poweroff: app:poweroff\n" },
])("does not warn when $label", async ({ policy }) => {
  // When
  const { result } = await lint(`name: shadow\n${task("poweroff")}commandAliases:\n${policy}`);
  // Then
  expect(result).toMatchObject({ valid: true, violations: [] });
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
    expect(finding?.suggestion?.includes("commandAliases.disabled")).toBe(aliasFixes);
  },
);

test("does not warn for a task named after a Lando flag", async () => {
  // When
  const { result } = await lint(
    `name: shadow\ntooling:\n  "-v":\n    cmd: echo flag\n    service: ':host'\n  "--version":\n    cmd: echo flag\n    service: ':host'\n`,
  );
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
        `name: shadow\ntoolingIncludes:\n  share:\n    file: ./tasks.yml\n    internal: ${internal}\n`,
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
      expect(result.violations.map(({ rule, reason, path }) => ({ rule, reason, path }))).toEqual(
        internal
          ? []
          : [{ rule: "landofile.tooling", reason: "built-in-command-id", path: ["tooling", "share:list"] }],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
