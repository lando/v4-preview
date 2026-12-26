import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, AppId, PluginManifest, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  AppPlanner,
  GlobalAppService,
  PathsService,
  PluginRegistry,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeExecutableAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import {
  type LoadGlobalPlanResult,
  loadGlobalPlan,
  loadObservedGlobalPlan,
  readGlobalLandofile,
} from "../../src/global-app/catalog.ts";
import { renderGlobalDist } from "../../src/global-app/dist-content.ts";
import { type GlobalPolicy, globalPolicyBucket } from "../../src/global-app/enablement.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { approvedTypeScriptFixture } from "../_support/project-typescript-approval.ts";
import { appRootOf, documentsOf } from "../provenance-support.ts";

const withGlobalFiles = async <A>(
  use: (fixture: {
    readonly root: string;
    readonly load: () => Promise<LoadGlobalPlanResult>;
    readonly loadObserved: () => Promise<Effect.Success<ReturnType<typeof loadObservedGlobalPlan>>>;
    readonly plannedPurposes: ReadonlyArray<string>;
    readonly read: () => Promise<Effect.Success<ReturnType<typeof readGlobalLandofile>>>;
    readonly setPolicy: (policy: GlobalPolicy) => Promise<void>;
    readonly setCatalog: (catalog: ReadonlyArray<PluginManifest>) => void;
    readonly setEnablement: (enabled: Record<string, boolean>) => Promise<void>;
  }) => Promise<A>,
  options: {
    readonly capabilities?: "supported" | "unsupported" | "unavailable";
    readonly catalog?: ReadonlyArray<PluginManifest>;
  } = {},
): Promise<A> => {
  const root = await mkdtemp(join(tmpdir(), "lando-global-layers-"));
  const dist = AbsolutePath.make(join(root, ".lando.dist.yml"));
  const paths = {
    root: AbsolutePath.make(root),
    distLandofile: dist,
    userLandofile: AbsolutePath.make(join(root, ".lando.yml")),
  };
  const plannedPurposes: string[] = [];
  let catalog = options.catalog ?? [
    Schema.decodeUnknownSync(PluginManifest)({
      name: "@lando/service-lando",
      version: "1.0.0",
      api: 4,
      contributes: {
        globalServices: [{ id: "mailpit", requires: { providerCapabilities: ["sharedCrossAppNetwork"] } }],
      },
    }),
  ];
  const globalApp = GlobalAppService.of({
    id: "global",
    providerId: Effect.succeed(ProviderId.make("lando")),
    root: Effect.succeed(paths.root),
    paths: Effect.succeed(paths),
    ensureRoot: Effect.void,
    ensureUserLandofile: Effect.succeed({ path: paths.userLandofile, created: false }),
    ensureRunning: () => Effect.succeed([]),
    regenerateDist: () => Effect.succeed({ path: dist, status: "unchanged", serviceIds: [] }),
  });
  const layer = Layer.mergeAll(
    makeTestStateStore().layer,
    approvedTypeScriptFixture(root),
    BunFileSystem.layer,
    Layer.succeed(PathsService, makeLandoPaths()),
    Layer.succeed(
      PluginRegistry,
      PluginRegistry.of({
        list: Effect.sync(() => catalog),
        declaredProviderCapabilities: () =>
          options.capabilities === "unavailable"
            ? undefined
            : options.capabilities === "unsupported"
              ? { ...TestRuntimeProvider.capabilities, sharedCrossAppNetwork: false }
              : TestRuntimeProvider.capabilities,
        load: () => Effect.die("unused"),
        loadServiceType: () => Effect.die("unused"),
        loadServiceFeature: () => Effect.die("unused"),
        loadAppFeature: () => Effect.die("unused"),
      }),
    ),
    Layer.succeed(GlobalAppService, globalApp),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: (plan) => {
          expect(typeof plan === "string" ? plan : plan?.provider).toBe(ProviderId.make("lando"));
          return Effect.succeed(TestRuntimeProvider);
        },
      }),
    ),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: (landofile, options) =>
          Effect.gen(function* () {
            plannedPurposes.push(options.purpose);
            const cwd = yield* discoveryCwd();
            expect(cwd).toBe(root);
            expect(landofile.document).toMatchObject({ name: "global", provider: "lando" });
            return makeExecutableAppPlanFixture({
              id: AppId.make("global"),
              name: landofile.document.name ?? "global",
              slug: "global",
              root: AbsolutePath.make(cwd),
              provider: landofile.document.provider ?? ProviderId.make("docker"),
              services: {},
            });
          }),
      }),
    ),
  );
  const load = () => Effect.runPromise(loadGlobalPlan({ purpose: "create" }).pipe(Effect.provide(layer)));
  const loadObserved = () => Effect.runPromise(loadObservedGlobalPlan().pipe(Effect.provide(layer)));
  const read = () => Effect.runPromise(readGlobalLandofile().pipe(Effect.provide(layer)));
  const setPolicy = (policy: GlobalPolicy) =>
    Effect.runPromise(
      globalPolicyBucket().pipe(
        Effect.flatMap((bucket) => bucket.set(policy)),
        Effect.provide(layer),
      ),
    );
  const setEnablement = (enabled: Record<string, boolean>) =>
    Effect.runPromise(
      globalPolicyBucket().pipe(
        Effect.flatMap((bucket) =>
          bucket.set({
            revision: 1,
            plugins: {
              "@lando/service-lando": {
                contributions: Object.fromEntries(
                  Object.entries(enabled).map(([id, value]) => [
                    id,
                    { defaultEnabled: true, enabled: value },
                  ]),
                ),
              },
            },
          }),
        ),
        Effect.provide(layer),
      ),
    );
  try {
    await writeFile(
      dist,
      "name: global\nservices:\n  mailpit:\n    type: lando\n    environment:\n      KEEP: generated\n      CHANGE: generated\n    command: [generated, command]\n",
    );
    return await use({
      root,
      load,
      loadObserved,
      plannedPurposes,
      read,
      setPolicy,
      setEnablement,
      setCatalog: (next) => {
        catalog = next;
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("preserves nested generated maps when the canonical overlay replaces a command array", async () => {
  // Given a partial authored service override.
  await withGlobalFiles(async ({ root, load }) => {
    await writeFile(
      join(root, ".lando.yml"),
      "services:\n  mailpit:\n    environment:\n      CHANGE: authored\n    command: [authored]\n",
    );
    // When the global app is planned.
    const loaded = await load();
    // Then generated siblings survive and scalar arrays replace rather than append.
    expect(loaded.materialized).toBe(true);
    if (!loaded.materialized) throw new Error("expected materialized plan");
    expect(loaded.landofile.document.services?.[ServiceName.make("mailpit")]).toMatchObject({
      type: "lando",
      environment: { KEEP: "generated", CHANGE: "authored" },
      command: ["authored"],
    });
  });
});

test("global directives are consumed before the managed-provider plan", async () => {
  await withGlobalFiles(async ({ root, load }) => {
    await writeFile(
      join(root, ".lando.yml"),
      "provider: docker\nservices:\n  mailpit:\n    environment:\n      CHANGE: !reset\n    routes: !override\n      - global.test\n",
    );
    const loaded = await load();
    expect(loaded.materialized).toBe(true);
    if (!loaded.materialized) throw new Error("Expected a global plan.");
    expect(loaded.landofile.document.services?.[ServiceName.make("mailpit")]?.environment).toEqual({
      KEEP: "generated",
    });
    expect(loaded.landofile.document.services?.[ServiceName.make("mailpit")]?.routes).toEqual([
      "global.test",
    ]);
    expect(loaded.plan.provider).toBe(ProviderId.make("lando"));
  });
});

test("global loading materializes typed sites before per-layer validation", async () => {
  // Given
  await withGlobalFiles(async ({ root, load }) => {
    await writeFile(
      join(root, ".lando.base.yml"),
      'services:\n  mailpit:\n    init: "{{ eq(recipe.flag, false) }}"\n',
    );
    await writeFile(
      join(root, ".lando.yml"),
      [
        "recipe:",
        "  id: lamp",
        "  version: 0.1.0",
        "  options:",
        "    flag: false",
        "  producer:",
        "    sourceKind: bundled",
        '    packageName: "@lando/recipe-lamp"',
        "    recipeId: lamp",
        "    manifestVersion: 0.1.0",
        `    contentDigest: sha256:${"0".repeat(64)}`,
        "",
      ].join("\n"),
    );
    // When
    const loaded = await load();
    // Then
    if (!loaded.materialized) throw new Error("Expected global Landofile");
    expect(loaded.landofile.document.services?.[ServiceName.make("mailpit")]?.init).toBe(true);
  });
});

test("global loading compiles typed expressions with the shared validator", async () => {
  await withGlobalFiles(async ({ root, load }) => {
    // Given
    await writeFile(join(root, ".lando.yml"), 'services:\n  web:\n    init: "{{ eq(1, 2) }}"\n');
    // When
    const result = await load();
    // Then
    if (!result.materialized) throw new Error("Expected global Landofile");
    expect(result.landofile.document.services?.[ServiceName.make("web")]?.init).toBe(false);
  });
});

test("merges all six global YAML layers in low-to-high precedence", async () => {
  // Given each layer overrides the keys introduced by its predecessors.
  await withGlobalFiles(async ({ root, load }) => {
    const names = [
      ".lando.base.yml",
      ".lando.dist.yml",
      ".lando.upstream.yml",
      ".lando.yml",
      ".lando.local.yml",
      ".lando.user.yml",
    ];
    for (const [index, name] of names.entries()) {
      const environment = Array.from(
        { length: 6 - index },
        (_, key) => `      L${key + index}: layer${index}`,
      ).join("\n");
      await writeFile(join(root, name), `services:\n  mailpit:\n    environment:\n${environment}\n`);
    }
    // When the global app is planned.
    const loaded = await load();
    // Then each key reflects the highest layer that authored it.
    if (!loaded.materialized) throw new Error("expected materialized plan");
    expect(loaded.landofile.document.services?.[ServiceName.make("mailpit")]?.environment).toEqual({
      L0: "layer0",
      L1: "layer1",
      L2: "layer2",
      L3: "layer3",
      L4: "layer4",
      L5: "layer5",
    });
  });
});

for (const content of [undefined, "", "# User overrides for the global Lando app.\n"]) {
  test(`preserves generated services when the overlay is ${content === undefined ? "missing" : content === "" ? "empty" : "comment-only"}`, async () => {
    // Given an absent or empty authored layer.
    await withGlobalFiles(async ({ root, load }) => {
      if (content !== undefined) await writeFile(join(root, ".lando.yml"), content);
      // When the global app is planned.
      const loaded = await load();
      // Then the generated configuration remains available.
      if (!loaded.materialized) throw new Error("expected materialized plan");
      expect(loaded.landofile.document.services?.[ServiceName.make("mailpit")]?.environment).toEqual({
        KEEP: "generated",
        CHANGE: "generated",
      });
    });
  });
}

for (const [content, tag, pathKey] of [
  ["services:\n  broken line\n", "LandofileParseError", "filePath"],
  ["unsupported: true\n", "LandofileValidationError", "file"],
  ["services:\n  mailpit:\n    home: wrong\n", "LandofileValidationError", "file"],
] as const) {
  test(`attributes ${tag} to the invalid canonical layer`, async () => {
    // Given invalid authored YAML or schema content.
    await withGlobalFiles(async ({ root, load }) => {
      const file = join(root, ".lando.yml");
      await writeFile(file, content);
      // When the global app loads, then it rejects with the actual source path.
      const result = await load().catch((error: unknown) => error);
      expect(result).toMatchObject({ _tag: tag, [pathKey]: file });
    });
  });
}

test("pins reserved global identity and provider when an authored layer changes them", async () => {
  // Given authored identity and provider values that differ from the managed values.
  await withGlobalFiles(async ({ root, load }) => {
    await writeFile(join(root, ".lando.yml"), "name: authored\nprovider: docker\n");
    // When the global app is planned.
    const loaded = await load();
    // Then both the effective Landofile and plan keep their global identity.
    if (!loaded.materialized) throw new Error("expected materialized plan");
    expect(loaded.landofile.document).toMatchObject({ name: "global", provider: "lando" });
    expect(loaded.plan).toMatchObject({ name: "global", provider: "lando", root });
  });
});

for (const content of [
  "name: other\nprovider: docker\n",
  "name: !reset\nprovider: !reset\n",
  'name: "{{ env.LANDO_FORCED_NAME }}"\nprovider: "{{ env.LANDO_FORCED_PROVIDER }}"\n',
  'name: "{{ app.name }}"\nprovider: "{{ app.provider }}"\n',
]) {
  test(`drops authored identity sites before materialization: ${content.trim()}`, async () => {
    await withGlobalFiles(async ({ root, load }) => {
      await writeFile(join(root, ".lando.yml"), content);
      const result = await load();
      if (!result.materialized) throw new Error("Expected global Landofile");
      expect(result.landofile.document).toMatchObject({ name: "global", provider: "lando" });
      expect(
        result.landofile.pendingSites.some((site) => site.path[0] === "name" || site.path[0] === "provider"),
      ).toBe(false);
    });
  });
}

for (const form of [".lando.local.ts", ".lando.ts"]) {
  test(`loads the global TypeScript layer ${form} from an unrelated cwd`, async () => {
    await withGlobalFiles(async ({ root, load }) => {
      expect(process.cwd()).not.toBe(root);
      await writeFile(
        join(root, form),
        'export default { services: { mailpit: { environment: { CHANGE: "typescript" } } } };\n',
      );
      const result = await load();
      if (!result.materialized) throw new Error("Expected global Landofile");
      expect(result.landofile.document.services?.[ServiceName.make("mailpit")]?.environment?.CHANGE).toBe(
        "typescript",
      );
      expect(result.landofile.context.appRoot).toBe(AbsolutePath.make(root));
      expect(appRootOf(result.landofile)).toBe(root);
      expect(result.plan.root).toBe(AbsolutePath.make(root));
    });
  });
}

test("rejects conflicting YAML and TypeScript forms of a global layer", async () => {
  await withGlobalFiles(async ({ root, load }) => {
    await writeFile(join(root, ".lando.local.yml"), "services: {}\n");
    await writeFile(join(root, ".lando.local.ts"), 'export default { lando: "^4" };\n');
    await expect(load()).rejects.toMatchObject({
      _tag: "LandofileFormConflictError",
    });
  });
});

test("resolves a local include relative to the global layer", async () => {
  await withGlobalFiles(async ({ root, load }) => {
    await writeFile(
      join(root, "included.yml"),
      "services:\n  mailpit:\n    environment:\n      INCLUDED: local\n",
    );
    await writeFile(join(root, ".lando.local.ts"), 'export default { includes: ["included.yml"] };\n');
    const result = await load();
    if (!result.materialized) throw new Error("Expected global Landofile");
    expect(result.landofile.document.services?.[ServiceName.make("mailpit")]?.environment?.INCLUDED).toBe(
      "local",
    );
  });
});

for (const name of [
  ".lando.base.yml",
  ".lando.dist.yml",
  ".lando.upstream.yml",
  ".lando.yml",
  ".lando.local.yml",
  ".lando.user.yml",
]) {
  test(`validates the effective value after composing ${name}`, async () => {
    // Given an invalid service value and a later valid override where available.
    await withGlobalFiles(async ({ root, load }) => {
      await writeFile(join(root, ".lando.user.yml"), "services:\n  mailpit:\n    home: false\n");
      const file = join(root, name);
      await writeFile(file, "services:\n  mailpit:\n    home: wrong\n");
      // When the global app loads, then only the effective value is runtime-validated.
      const result = await load().catch((error: unknown) => error);
      expect(result).toMatchObject(
        name === ".lando.user.yml"
          ? { _tag: "LandofileValidationError", file }
          : { materialized: true, landofile: { document: { services: { mailpit: { home: false } } } } },
      );
    });
  });
}

test("locates an invalid service key in the global overlay", async () => {
  await withGlobalFiles(async ({ root, load }) => {
    const file = join(root, ".lando.yml");
    await writeFile(file, "services:\n  bad/name:\n    image: nginx\n");
    await expect(load()).rejects.toMatchObject({
      _tag: "LandofileValidationError",
      issues: [{ path: ["services", "bad/name"], source: { file, path: ["services", "bad/name"] } }],
    });
  });
});

test("keeps dist existence as the materialization gate despite authored layers", async () => {
  // Given authored content without a generated global app.
  await withGlobalFiles(async ({ root, load }) => {
    await rm(join(root, ".lando.dist.yml"));
    await writeFile(join(root, ".lando.yml"), "unsupported: true\n");
    // When the global app loads, then it is unmaterialized without parsing overlays.
    expect(await load()).toMatchObject({ materialized: false, paths: { root } });
  });
});

test("reads edited overlay content on repeated global loads", async () => {
  // Given a previously loaded authored overlay.
  await withGlobalFiles(async ({ root, load }) => {
    const file = join(root, ".lando.yml");
    await writeFile(file, "services:\n  mailpit:\n    environment:\n      CHANGE: first\n");
    await load();
    await writeFile(file, "services:\n  mailpit:\n    environment:\n      CHANGE: second\n");
    // When a subsequent load is performed.
    const loaded = await load();
    // Then it sees the new authored content.
    if (!loaded.materialized) throw new Error("expected materialized plan");
    expect(loaded.landofile.document.services?.[ServiceName.make("mailpit")]?.environment?.CHANGE).toBe(
      "second",
    );
  });
});

for (const name of [
  ".lando.base.yml",
  ".lando.dist.yml",
  ".lando.upstream.yml",
  ".lando.yml",
  ".lando.local.yml",
  ".lando.user.yml",
]) {
  test(`disabled service overrides in ${name} are omitted before expression evaluation and validation`, async () => {
    await withGlobalFiles(async ({ root, load, setEnablement }) => {
      await setEnablement({ mailpit: false });
      await writeFile(
        join(root, name),
        [
          "services:",
          "  mailpit:",
          '    init: "{{ eq(recipe.missing, true) }}"',
          "    home: invalid",
          "  custom:",
          "    type: lando",
          "    environment:",
          "      RETAIN: custom",
          "",
        ].join("\n"),
      );

      const loaded = await load();

      if (!loaded.materialized) throw new Error("Expected global Landofile");
      expect(loaded.landofile.document.services).not.toHaveProperty("mailpit");
      expect(loaded.landofile.document.services).toHaveProperty("custom.environment.RETAIN", "custom");
      expect(
        loaded.landofile.pendingSites.some(
          (site) => site.path[0] === "services" && site.path[1] === "mailpit",
        ),
      ).toBe(false);
    });
  });
}

test("disabled TypeScript include overrides stay omitted without removing authored content", async () => {
  await withGlobalFiles(async ({ root, load, setEnablement }) => {
    await setEnablement({ mailpit: false });
    await writeFile(
      join(root, "included.yml"),
      [
        "services:",
        "  mailpit:",
        '    init: "{{ eq(recipe.missing, true) }}"',
        "    home: false",
        "  custom:",
        "    type: lando",
        "",
      ].join("\n"),
    );
    await writeFile(join(root, ".lando.local.ts"), 'export default { includes: ["included.yml"] };\n');

    const disabled = await load();
    if (!disabled.materialized) throw new Error("Expected global Landofile");
    expect(disabled.landofile.document.services).not.toHaveProperty("mailpit");
    expect(disabled.landofile.document.services).toHaveProperty("custom");

    await setEnablement({ mailpit: true });
    await expect(load()).rejects.toMatchObject({ _tag: "ConfigExpressionError" });
  });
});

test("re-enabling restores the generated service and its preserved authored overrides", async () => {
  await withGlobalFiles(async ({ root, load, setEnablement }) => {
    await writeFile(
      join(root, ".lando.yml"),
      "services:\n  mailpit:\n    environment:\n      CHANGE: authored\n",
    );
    await setEnablement({ mailpit: false });
    const disabled = await load();
    if (!disabled.materialized) throw new Error("Expected global Landofile");
    expect(disabled.landofile.document.services).not.toHaveProperty("mailpit");

    await setEnablement({ mailpit: true });
    const enabled = await load();
    if (!enabled.materialized) throw new Error("Expected global Landofile");
    expect(enabled.landofile.document.services?.[ServiceName.make("mailpit")]?.environment).toEqual({
      KEEP: "generated",
      CHANGE: "authored",
    });
  });
});

test("service-map expressions cannot restore disabled services", async () => {
  await withGlobalFiles(async ({ root, load, setEnablement }) => {
    await setEnablement({ mailpit: false });
    await writeFile(
      join(root, ".lando.yml"),
      "services: \"{{ { mailpit: { type: 'lando' }, custom: { type: 'lando' } } }}\"\n",
    );
    const loaded = await load();
    if (!loaded.materialized) throw new Error("Expected global Landofile");
    expect(loaded.landofile.document.services).not.toHaveProperty("mailpit");
    expect(loaded.landofile.document.services).toHaveProperty("custom");
  });
});

for (const capabilities of ["unsupported", "unavailable"] as const) {
  test(`${capabilities} host capabilities omit authored contribution overrides before evaluation`, async () => {
    await withGlobalFiles(
      async ({ root, read }) => {
        await writeFile(
          join(root, ".lando.yml"),
          [
            "services:",
            "  mailpit:",
            '    init: "{{ eq(recipe.missing, true) }}"',
            "    home: invalid",
            "  custom:",
            "    type: lando",
            "",
          ].join("\n"),
        );
        const loaded = await read();
        if (!loaded.materialized) throw new Error("Expected global Landofile");
        expect(loaded.landofile.document.services).not.toHaveProperty("mailpit");
        expect(loaded.landofile.document.services).toHaveProperty("custom");
        expect(loaded.landofile.pendingSites.some((site) => site.path[1] === "mailpit")).toBe(false);
      },
      { capabilities },
    );
  });
}

test("an absent owner's retained disable intent does not suppress an authored service with the same id", async () => {
  await withGlobalFiles(
    async ({ root, read, setPolicy }) => {
      await setPolicy({
        revision: 1,
        plugins: {
          "@removed/plugin": {
            enabled: false,
            contributions: { mailpit: { defaultEnabled: true, enabled: false } },
          },
        },
      });
      await writeFile(
        join(root, ".lando.yml"),
        "services:\n  mailpit:\n    environment:\n      CUSTOM: authored\n",
      );
      const loaded = await read();
      if (!loaded.materialized) throw new Error("Expected global Landofile");
      expect(loaded.landofile.document.services?.[ServiceName.make("mailpit")]?.environment?.CUSTOM).toBe(
        "authored",
      );
    },
    { catalog: [] },
  );
});

test("authored dependencies repair a contribution's blocked default graph before admission", async () => {
  await withGlobalFiles(async ({ root, read, setCatalog }) => {
    const module = join(root, "router.ts");
    await writeFile(
      module,
      `export default (await import(${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))})).Effect.succeed({type:"lando",depends_on:[{service:"diagnostics"}]});`,
    );
    setCatalog([
      Schema.decodeUnknownSync(PluginManifest)({
        name: "@example/globals",
        version: "1.0.0",
        api: 4,
        contributes: {
          globalServices: [
            { id: "mailpit", module },
            { id: "diagnostics", enabledByDefault: false },
          ],
        },
      }),
    ]);
    await writeFile(
      join(root, ".lando.dist.yml"),
      "services:\n  mailpit:\n    type: lando\n    depends_on: [diagnostics]\n",
    );
    await writeFile(join(root, ".lando.yml"), "services:\n  mailpit:\n    depends_on: []\n");
    const loaded = await read();
    if (!loaded.materialized) throw new Error("Expected global Landofile");
    expect(loaded.resolution.entries.find((row) => row.id === "mailpit")).toMatchObject({
      state: "enabled",
      reasons: [],
      requiredServices: [],
      dependencyEvidence: "resolved",
    });
    expect(loaded.landofile.document.services?.[ServiceName.make("mailpit")]?.depends_on).toEqual([]);
  });
});

test("the composed reader prunes dependents of unsupported contributions while retaining valid intent", async () => {
  await withGlobalFiles(
    async ({ root, read, setCatalog }) => {
      const module = join(root, "router.ts");
      await writeFile(
        module,
        `export default (await import(${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))})).Effect.succeed({type:"lando",depends_on:[{service:"diagnostics"}]});`,
      );
      setCatalog([
        Schema.decodeUnknownSync(PluginManifest)({
          name: "@example/globals",
          version: "1.0.0",
          api: 4,
          contributes: {
            globalServices: [
              { id: "mailpit", module },
              { id: "diagnostics", requires: { providerCapabilities: ["sharedCrossAppNetwork"] } },
            ],
          },
        }),
      ]);
      await writeFile(
        join(root, ".lando.dist.yml"),
        "services:\n  mailpit:\n    type: lando\n    depends_on: [diagnostics]\n",
      );
      await writeFile(
        join(root, ".lando.yml"),
        'services:\n  mailpit:\n    environment:\n      DEFERRED: "{{ services.missing.host }}"\n',
      );
      const loaded = await read();
      if (!loaded.materialized) throw new Error("Expected global Landofile");
      expect(loaded.landofile.document.services).not.toHaveProperty("mailpit");
      expect(loaded.resolution.entries.find((row) => row.id === "mailpit")).toMatchObject({
        enabled: true,
        state: "blocked",
        reasons: ["dependency-unavailable:diagnostics"],
      });
      expect(loaded.resolution.errors).toEqual([]);
      expect(loaded.landofile.pendingSites.some((site) => site.path[1] === "mailpit")).toBe(false);
    },
    { capabilities: "unsupported" },
  );
});

test("the composed reader preserves exact deferred dependency sites for the planner", async () => {
  await withGlobalFiles(async ({ root, read }) => {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "services:",
        "  mailpit:",
        "    depends_on:",
        '      - "{{ app.name }}"',
        "  global:",
        "    type: lando",
        "",
      ].join("\n"),
    );
    const loaded = await read();
    if (!loaded.materialized) throw new Error("Expected global Landofile");
    expect(loaded.landofile.document.services).toHaveProperty("mailpit");
    expect(loaded.landofile.pendingSites.map((site) => site.path)).toContainEqual([
      "services",
      "mailpit",
      "depends_on",
      0,
      "service",
    ]);
    expect(loaded.resolution.entries.find((row) => row.id === "mailpit")).toMatchObject({
      state: "enabled",
      dependencyEvidence: "unavailable",
      reasons: ["dependency-pending"],
    });
    const sources = documentsOf(loaded.landofile);
    expect(sources.map((source) => source.file)).toContain(join(root, ".lando.yml"));
    expect(sources.find((source) => source.file === join(root, ".lando.yml"))?.content).toContain("app.name");
  });
});

test("literal missing dependencies still fail before the planner", async () => {
  await withGlobalFiles(async ({ root, read }) => {
    await writeFile(
      join(root, ".lando.yml"),
      'services:\n  mailpit:\n    depends_on: ["{{ app.name }}", missing]\n',
    );
    await expect(read()).rejects.toMatchObject({ _tag: "GlobalAppError", operation: "resolution" });
  });
});

test("global observation plans existing while lifecycle loading plans create", async () => {
  await withGlobalFiles(async ({ load, loadObserved, plannedPurposes }) => {
    await loadObserved();
    expect(plannedPurposes).toEqual(["existing"]);
    await load();
    expect(plannedPurposes).toEqual(["existing", "create"]);
  });
});

describe("a generated file from an older Lando", () => {
  const olderDist = renderGlobalDist({
    mailpit: {
      type: "compose",
      image: "docker.io/axllent/mailpit:v1.0.0",
      routes: [{ hostname: "mailpit.{{ proxy.defaultDomain }}", endpoint: 8025 }],
    },
  });

  test("reads as what this version generates, with the user's overrides", async () => {
    await withGlobalFiles(async ({ root, read }) => {
      const dist = join(root, ".lando.dist.yml");
      await writeFile(dist, olderDist);
      await writeFile(
        join(root, ".lando.yml"),
        "services:\n  mailpit:\n    environment:\n      KEEP: authored\n",
      );
      const result = await read();
      if (!result.materialized) throw new Error("expected a materialized global app");
      expect(result.landofile.document.services?.[ServiceName.make("mailpit")]).toMatchObject({
        routes: [{ hostname: "mailpit.{{ router.defaultDomain }}", endpoint: 8025 }],
        environment: { KEEP: "authored" },
      });
      // Reading never rewrites the file; only a global mutation publishes it.
      expect(await readFile(dist, "utf8")).toBe(olderDist);
    });
  });

  test("reads past the runtime: 4 line every older version wrote", async () => {
    await withGlobalFiles(async ({ root, read }) => {
      const [marker, hint, , name, ...rest] = renderGlobalDist({
        mailpit: { type: "compose", image: "docker.io/axllent/mailpit:v1.0.0" },
      }).split("\n");
      const body = [name, "runtime: 4", ...rest].join("\n");
      const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex");
      const dist = join(root, ".lando.dist.yml");
      await writeFile(dist, [marker, hint, `# lando-global-dist-sha256: ${hash}`, body].join("\n"));
      const result = await read();
      if (!result.materialized) throw new Error("expected a materialized global app");
      expect(result.landofile.document.services).toHaveProperty("mailpit");
    });
  });

  test("still reports the file when a user edited it", async () => {
    await withGlobalFiles(async ({ root, read }) => {
      const dist = join(root, ".lando.dist.yml");
      await writeFile(dist, `${olderDist}# mine\n`);
      await expect(read()).rejects.toMatchObject({ _tag: "LandofileValidationError", file: dist });
    });
  });
});
