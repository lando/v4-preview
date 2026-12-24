// Historical bytes written by origin/main 140f4828f (v3), the pinned old writer (v7),
// origin/main bfc9496f2 (v8, persisted from the v7 corpus), and scanner writer 0c7b08c9c
// (v9, persisted from the v8 corpus with keepAlive intent added to the web listener).
// Never regenerate these fixture files from the code under test.
// Each future state-version bump adds a new snapshot alongside this corpus.
import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { APPLIED_STATE_VERSION, makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { AbsolutePath, AppId, RouteText, ServiceName } from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Schema } from "effect";

const v3Fixtures = join(import.meta.dir, "fixtures/applied-state-v3");
const v7Fixtures = join(import.meta.dir, "fixtures/applied-state-v7");
const access = { enforce: async () => undefined, verify: async () => undefined };

const openState = (root: string) =>
  makePluginStateStore(makeStateStore({ privateFileAccess: access }), AbsolutePath.make(root), access);

const expectMigratedNetworkVocabulary = (plan: {
  readonly services: Readonly<Record<string, { readonly endpoints: readonly unknown[] }>>;
  readonly routes: readonly { readonly filters?: readonly unknown[]; readonly hostname: string }[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}) => {
  const web = plan.services[ServiceName.make("web")];
  expect(web?.endpoints).toEqual([
    {
      kind: "internal",
      protocol: "http",
      port: 8080,
      name: "Web.ui",
      scan: { path: "/health" },
    },
    {
      kind: "published",
      protocol: "http",
      port: 8080,
      publication: { hostPort: 18080 },
    },
    {
      kind: "internal",
      protocol: "unix",
      socketPath: "/run/demo.sock",
    },
  ]);
  expect(plan.routes[0]?.filters).toEqual([
    { kind: "stripPrefix", prefix: "/old" },
    { kind: "addPrefix", prefix: "/new" },
    {
      kind: "requestHeader",
      name: "merge-request",
      header: "X-Request",
      value: 'yes: "quoted"\nnext',
    },
    {
      kind: "responseHeader",
      name: "merge-response",
      header: "X-Response",
      value: "false",
    },
    {
      kind: "redirect",
      to: "https://example.com/new?q=one#two",
      permanent: true,
    },
  ]);
  expect(plan.routes.slice(1).every((route) => route.filters === undefined)).toBe(true);
  // Opaque extension payload keeps its own historical keys; migration never rewrites it.
  expect(plan.extensions?.opaque).toEqual({ _tag: "internal", type: "redirect" });
};

type PersistedPlan = {
  readonly id: string;
  readonly root: string;
  readonly services: Readonly<
    Record<
      string,
      { readonly endpoints: readonly { kind?: string; _tag?: string }[]; readonly primary?: boolean }
    >
  >;
  readonly routes: readonly { readonly filters?: readonly { kind?: string; type?: string }[] }[];
  readonly extensions?: { readonly opaque?: unknown };
};

const expectPersistedKindKeys = (plan: PersistedPlan) => {
  const endpoints = plan.services.web?.endpoints ?? [];
  expect(endpoints.map((endpoint) => endpoint.kind)).toEqual(["internal", "published", "internal"]);
  expect(endpoints.every((endpoint) => endpoint._tag === undefined)).toBe(true);
  const filters = plan.routes[0]?.filters ?? [];
  expect(filters.map((filter) => filter.kind)).toEqual([
    "stripPrefix",
    "addPrefix",
    "requestHeader",
    "responseHeader",
    "redirect",
  ]);
  expect(filters.every((filter) => filter.type === undefined)).toBe(true);
  // Opaque extension payload keeps its own historical keys after an ordinary rewrite.
  expect(plan.extensions?.opaque).toEqual({ _tag: "internal", type: "redirect" });
};

// The historical plugin contributed both aliases via ServiceFeatureContext.addHostAlias.
// Main's authored hostnames validator rejected these spellings, but its plan schema did not.
for (const file of new Bun.Glob("**/*.json").scanSync(v3Fixtures)) {
  test(`reads historical v3 ${file} through the applied-state store`, async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-state-corpus-"));
    const record = file.endsWith("applied-plans.json");
    const target = join(root, record ? "applied-plans.json" : "applied-plans/historical.json");
    try {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(v3Fixtures, file), target);
      const state = openState(root);
      const store = record
        ? makeAppliedPlanStore({ providerId: "podman", layout: "record" })
        : makeAppliedPlanStore({ providerId: "docker", layout: "per-app" });

      const read = await Effect.runPromise(
        store.inspectAppliedPlan(state, { id: AppId.make("historical"), kind: "user" }),
      );

      expect(read.status).toBe("readable");
      if (read.status !== "readable") throw new Error(`Historical state is ${read.status}`);
      expect(Object.keys(read.plan.services)).toEqual(["web", "worker"]);
      expect(read.plan.root).toBe(AbsolutePath.make("/srv/apps/historical"));
      expect(read.plan.routes.map(({ hostname, scheme }) => ({ hostname, scheme }))).toEqual([
        { hostname: "exact.lndo.site", scheme: "https" },
        { hostname: "*.x.lndo.site", scheme: "https" },
        { hostname: "*-x.lndo.site", scheme: "https" },
        { hostname: "wild.*.x.lndo.site", scheme: "http" },
      ]);
      for (const service of Object.values(read.plan.services)) {
        expect(service.hostAliases).toEqual([
          { hostname: "valid_alias", ip: "127.0.0.2" },
          { hostname: "host.lando.internal", ip: "host-gateway" },
        ]);
      }
      expect(read.plan.services[ServiceName.make("web")]?.certs).toEqual({
        cn: "web.historical.internal",
        sans: [
          "web",
          "web.historical.internal",
          "exact.lndo.site",
          "*.x.lndo.site",
          "*.lndo.site",
          "localhost",
          "127.0.0.1",
        ],
        caId: "test",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

const v7Cases = [
  {
    name: "lando/applied-plans/historical.json",
    source: join(v7Fixtures, "lando/applied-plans/historical.json"),
    target: "applied-plans/historical.json",
    providerId: "lando" as const,
    layout: "per-app" as const,
    appId: "historical",
  },
  {
    name: "podman/applied-plans.json",
    source: join(v7Fixtures, "podman/applied-plans.json"),
    target: "applied-plans.json",
    providerId: "podman" as const,
    layout: "record" as const,
    appId: "historical",
  },
] as const;

for (const fixture of v7Cases) {
  test(`reads old-writer v7 ${fixture.name} without rewriting the fixture bytes`, async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-state-v7-"));
    const target = join(root, fixture.target);
    try {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(fixture.source, target);
      const before = await readFile(target);
      const state = openState(root);
      const store =
        fixture.layout === "record" ? makeAppliedPlanStore(fixture) : makeAppliedPlanStore(fixture);

      const read = await Effect.runPromise(
        store.inspectAppliedPlan(state, { id: AppId.make(fixture.appId), kind: "user" }),
      );

      expect(read.status).toBe("readable");
      if (read.status !== "readable") throw new Error(`v7 state is ${read.status}`);
      expect(Object.keys(read.plan.services)).toEqual(["web", "worker"]);
      expect(read.plan.root).toBe(AbsolutePath.make(`/srv/apps/${fixture.appId}`));
      expectMigratedNetworkVocabulary(read.plan);
      // Read-time migration is in-memory only: the durable envelope stays v7 with old keys.
      expect(Buffer.compare(await readFile(target), before)).toBe(0);
      const onDisk = JSON.parse(before.toString("utf8")) as { version: number; data: unknown };
      expect(onDisk.version).toBe(7);
      expect(JSON.stringify(onDisk)).toContain('"_tag"');
      expect(JSON.stringify(onDisk)).toContain('"type":"stripPrefix"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`ordinary persist of v7 ${fixture.name} writes one current envelope with kind keys`, async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-state-v7-write-"));
    const target = join(root, fixture.target);
    try {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(fixture.source, target);
      const state = openState(root);
      const store =
        fixture.layout === "record" ? makeAppliedPlanStore(fixture) : makeAppliedPlanStore(fixture);
      const read = await Effect.runPromise(
        store.inspectAppliedPlan(state, { id: AppId.make(fixture.appId), kind: "user" }),
      );
      expect(read.status).toBe("readable");
      if (read.status !== "readable") throw new Error(`v7 state is ${read.status}`);

      await Effect.runPromise(store.persistAppliedPlan(state, read.plan));

      const envelope = JSON.parse(await readFile(target, "utf8")) as {
        version: number;
        data: Record<string, PersistedPlan> | PersistedPlan;
      };
      expect(envelope.version).toBe(APPLIED_STATE_VERSION);
      const plan =
        fixture.layout === "record"
          ? (envelope.data as Record<string, PersistedPlan>)[fixture.appId]
          : (envelope.data as PersistedPlan);
      if (plan === undefined) throw new Error("missing persisted plan");
      expectPersistedKindKeys(plan);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("podman record remove migrates survivors into one current map", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-state-v7-survivor-"));
  const target = join(root, "applied-plans.json");
  try {
    await mkdir(root, { recursive: true });
    await copyFile(join(v7Fixtures, "podman/applied-plans.json"), target);
    const state = openState(root);
    const store = makeAppliedPlanStore({ providerId: "podman", layout: "record" });

    await Effect.runPromise(store.removeAppliedPlan(state, { id: AppId.make("historical"), kind: "user" }));

    const envelope = JSON.parse(await readFile(target, "utf8")) as {
      version: number;
      data: Record<string, PersistedPlan>;
    };
    expect(envelope.version).toBe(APPLIED_STATE_VERSION);
    expect(Object.keys(envelope.data)).toEqual(["survivor"]);
    const survivor = envelope.data.survivor;
    if (survivor === undefined) throw new Error("Missing survivor in rewritten map");
    expect(survivor.id).toBe("survivor");
    expect(survivor.root).toBe("/srv/apps/survivor");
    expectPersistedKindKeys(survivor);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  {
    name: "mixed endpoint leaf on a second app",
    mutate: (data: Record<string, unknown>) => {
      const survivor = structuredClone(data.survivor) as {
        services: { web: { endpoints: Record<string, unknown>[] } };
      };
      const endpoint = survivor.services.web.endpoints[0];
      if (endpoint === undefined) throw new Error("missing endpoint");
      survivor.services.web.endpoints[0] = { ...endpoint, kind: "internal" };
      return { ...data, survivor };
    },
  },
  {
    name: "non-record second entry",
    mutate: (data: Record<string, unknown>) => ({ ...data, survivor: "nope" }),
  },
  {
    name: "map key / plan.id mismatch",
    mutate: (data: Record<string, unknown>) => {
      const survivor = structuredClone(data.survivor) as { id: string };
      survivor.id = "other";
      return { ...data, survivor };
    },
  },
] as const)("invalid podman map ($name) stays byte-identical under mutation", async (scenario) => {
  const root = await mkdtemp(join(tmpdir(), "lando-state-v7-invalid-"));
  const target = join(root, "applied-plans.json");
  try {
    const source = JSON.parse(await readFile(join(v7Fixtures, "podman/applied-plans.json"), "utf8")) as {
      version: number;
      data: Record<string, unknown>;
    };
    const payload = {
      version: source.version,
      data: scenario.mutate(source.data),
    };
    await writeFile(target, `${JSON.stringify(payload, null, 2)}\n`);
    const before = await readFile(target);
    const state = openState(root);
    const store = makeAppliedPlanStore({ providerId: "podman", layout: "record" });

    const inspect = await Effect.runPromise(
      store.inspectAppliedPlan(state, { id: AppId.make("historical"), kind: "user" }),
    );
    expect(inspect.status).toBe("unreadable");

    const removeFailure = await Effect.runPromise(
      Effect.flip(store.removeAppliedPlan(state, { id: AppId.make("historical"), kind: "user" })),
    );
    expect(removeFailure).toMatchObject({
      _tag: "ProviderUnavailableError",
      operation: "applied-state.remove",
    });

    expect(Buffer.compare(await readFile(target), before)).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const newerVersionLayouts = [
  {
    name: "per-app",
    providerId: "lando",
    layout: "per-app",
    target: "applied-plans/historical.json",
    source: join(v7Fixtures, "lando/applied-plans/historical.json"),
    scope: "app",
  },
  {
    name: "record",
    providerId: "podman",
    layout: "record",
    target: "applied-plans.json",
    source: join(v7Fixtures, "podman/applied-plans.json"),
    scope: "provider",
  },
] as const;

for (const fixture of newerVersionLayouts) {
  test(`future envelope on ${fixture.name} layout is newer-version and preserves bytes`, async () => {
    const root = await mkdtemp(join(tmpdir(), `lando-state-newer-${fixture.name}-`));
    const target = join(root, fixture.target);
    try {
      await mkdir(dirname(target), { recursive: true });
      const source = JSON.parse(await readFile(fixture.source, "utf8")) as {
        version: number;
        data: unknown;
      };
      const writtenBy = "4.15.0";
      const payload = { version: APPLIED_STATE_VERSION + 1, writtenBy, data: source.data };
      await writeFile(target, `${JSON.stringify(payload, null, 2)}\n`);
      const before = await readFile(target);
      const state = openState(root);
      const store =
        fixture.layout === "record" ? makeAppliedPlanStore(fixture) : makeAppliedPlanStore(fixture);

      const inspect = await Effect.runPromise(
        store.inspectAppliedPlan(state, { id: AppId.make("historical"), kind: "user" }),
      );
      expect(inspect).toMatchObject({
        status: "newer-version",
        path: target,
        writtenBy,
        storedVersion: APPLIED_STATE_VERSION + 1,
        supportedVersion: APPLIED_STATE_VERSION,
      });

      const strictFailure = await Effect.runPromise(
        Effect.flip(store.loadAppliedPlanStrict(state, { id: AppId.make("historical"), kind: "user" })),
      );
      expect(strictFailure).toMatchObject({
        _tag: "AppliedStateVersionError",
        providerId: fixture.providerId,
        operation: "applied-state.read",
        path: target,
        writtenBy,
        storedVersion: APPLIED_STATE_VERSION + 1,
        supportedVersion: APPLIED_STATE_VERSION,
        scope: fixture.scope,
        appId: "historical",
      });

      const removeFailure = await Effect.runPromise(
        Effect.flip(store.removeAppliedPlan(state, { id: AppId.make("historical"), kind: "user" })),
      );
      expect(removeFailure).toMatchObject({
        _tag: "AppliedStateVersionError",
        operation: "applied-state.remove",
        writtenBy,
        storedVersion: APPLIED_STATE_VERSION + 1,
        supportedVersion: APPLIED_STATE_VERSION,
        scope: fixture.scope,
      });

      const inventory =
        fixture.layout === "record"
          ? await Effect.runPromise(makeAppliedPlanStore(fixture).listAppliedPlans(state))
          : await Effect.runPromise(store.listAppliedPlans(state, root));
      expect(inventory.plans).toEqual([]);
      expect(inventory.unreadable).toEqual([
        {
          ...(fixture.layout === "per-app" ? { appId: AppId.make("historical") } : {}),
          path: target,
          reason: "newer-version",
          writtenBy,
          storedVersion: APPLIED_STATE_VERSION + 1,
          supportedVersion: APPLIED_STATE_VERSION,
        },
      ]);

      expect(Buffer.compare(await readFile(target), before)).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("malformed current envelope stays unreadable, not newer-version", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-state-malformed-vs-newer-"));
  const target = join(root, "applied-plans/historical.json");
  try {
    await mkdir(dirname(target), { recursive: true });
    const bytes = `${JSON.stringify({ version: APPLIED_STATE_VERSION, data: { not: "a plan" } }, null, 2)}\n`;
    await writeFile(target, bytes);
    const state = openState(root);
    const store = makeAppliedPlanStore({ providerId: "lando", layout: "per-app" });
    const inspect = await Effect.runPromise(
      store.inspectAppliedPlan(state, { id: AppId.make("historical"), kind: "user" }),
    );
    expect(inspect.status).toBe("unreadable");
    const failure = await Effect.runPromise(
      Effect.flip(store.loadAppliedPlanStrict(state, { id: AppId.make("historical"), kind: "user" })),
    );
    expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", operation: "applied-state.read" });
    expect(await readFile(target, "utf8")).toBe(bytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("current decode rejects old discriminators and never migrates", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-state-current-old-keys-"));
  const target = join(root, "applied-plans/historical.json");
  try {
    const source = JSON.parse(
      await readFile(join(v7Fixtures, "lando/applied-plans/historical.json"), "utf8"),
    ) as { version: number; data: unknown };
    // Stamp the current version while leaving the old endpoint/filter keys intact.
    await mkdir(dirname(target), { recursive: true });
    await writeFile(
      target,
      `${JSON.stringify({ version: APPLIED_STATE_VERSION, data: source.data }, null, 2)}\n`,
    );
    const before = await readFile(target);
    const state = openState(root);
    const store = makeAppliedPlanStore({ providerId: "lando", layout: "per-app" });

    const read = await Effect.runPromise(
      store.inspectAppliedPlan(state, { id: AppId.make("historical"), kind: "user" }),
    );
    expect(read.status).toBe("unreadable");
    expect(Buffer.compare(await readFile(target), before)).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const additiveLayouts = [
  {
    name: "lando/applied-plans/historical.json",
    target: "applied-plans/historical.json",
    providerId: "lando" as const,
    layout: "per-app" as const,
    appId: "historical",
  },
  {
    name: "podman/applied-plans.json",
    target: "applied-plans.json",
    providerId: "podman" as const,
    layout: "record" as const,
    appId: "historical",
  },
] as const;

const additiveCases = ([8, 9] as const).flatMap((version) =>
  additiveLayouts.map((fixture) => ({ ...fixture, version })),
);

for (const fixture of additiveCases) {
  test(`reads v${fixture.version} ${fixture.name} unchanged and persists it as the current envelope`, async () => {
    const root = await mkdtemp(join(tmpdir(), `lando-state-v${fixture.version}-`));
    const target = join(root, fixture.target);
    const sourcePath = join(import.meta.dir, `fixtures/applied-state-v${fixture.version}`, fixture.name);
    try {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(sourcePath, target);
      const before = await readFile(target);
      const state = openState(root);
      const store =
        fixture.layout === "record" ? makeAppliedPlanStore(fixture) : makeAppliedPlanStore(fixture);

      const read = await Effect.runPromise(
        store.inspectAppliedPlan(state, { id: AppId.make(fixture.appId), kind: "user" }),
      );

      expect(read.status).toBe("readable");
      if (read.status !== "readable") throw new Error(`v${fixture.version} state is ${read.status}`);
      expect(Object.keys(read.plan.services)).toEqual(["web", "worker"]);
      expectMigratedNetworkVocabulary(read.plan);
      expect(Buffer.compare(await readFile(target), before)).toBe(0);
      const keepAliveServices = Object.values(read.plan.services).flatMap((service) => {
        const authority = service.listenerAuthority;
        return authority?.owner === "application" && authority.keepAlive ? [service.name] : [];
      });
      expect(keepAliveServices).toEqual(fixture.version === 9 ? [ServiceName.make("web")] : []);
      for (const service of Object.values(read.plan.services)) {
        expect(Object.values(service.environment ?? {}).some(Schema.is(RouteText))).toBe(false);
      }

      await Effect.runPromise(store.persistAppliedPlan(state, read.plan));
      const envelope = JSON.parse(await readFile(target, "utf8")) as {
        version: number;
        data: Record<string, PersistedPlan> | PersistedPlan;
      };
      expect(envelope.version).toBe(APPLIED_STATE_VERSION);
      const source = JSON.parse(before.toString("utf8")) as {
        data: PersistedPlan | Record<string, PersistedPlan>;
      };
      const expected = (plan: PersistedPlan) => ({
        ...plan,
        primaryService: "web",
        services: Object.fromEntries(
          Object.entries(plan.services).map(([name, { primary: _primary, ...rest }]) => [
            name,
            { ...rest, processUser: { source: "image" } },
          ]),
        ),
      });
      expect(envelope.data).toEqual(
        fixture.layout === "per-app"
          ? expected(source.data as PersistedPlan)
          : Object.fromEntries(
              Object.entries(source.data as Record<string, PersistedPlan>).map(([id, plan]) => [
                id,
                expected(plan),
              ]),
            ),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
