import { expect, test } from "bun:test";
import { chmod, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { databaseAdminSeedPath, makeLandoPaths } from "@lando/paths";
import { safeTempBase } from "@lando/paths/testing";
import {
  AbsolutePath,
  type AppPlan,
  PortNumber,
  PortablePath,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  DatabaseCredentialConvergence,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  UserAppResolver,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Stream } from "effect";
import {
  readCredentialConvergenceFailures,
  recordCredentialConvergence,
} from "../../src/lifecycle/credential-convergence-failures.ts";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { layer as credentialConvergence } from "../../src/operations/database-credential-convergence.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { mssqlExec } from "../lifecycle/mssql-exec-support.ts";
import { identityPlan, identityTarget } from "./data-identity-support.ts";
import { makeHarness, web } from "./start-progress-topology-support.ts";

const catalog = {
  postgres: { image: "postgres:16", mount: "/var/lib/postgresql/data", port: 5432, user: "app_user" },
  mssql: {
    image: "mcr.microsoft.com/mssql/server:2022-latest",
    mount: "/var/opt/mssql",
    port: 1433,
    user: "sa",
  },
} as const;

const databasePlan = (family: keyof typeof catalog): AppPlan => {
  const { command: _command, sqlite: _sqlite, nonSqlCreds: _nonSqlCreds, ...base } = web;
  const { image, mount, port, user } = catalog[family];
  const db: ServicePlan = makeServicePlanFixture({
    ...base,
    extensions: { "@lando/core/catalog-database": image },
    type: family,
    serviceTypeId: family,
    artifact: { kind: "ref", ref: image },
    mounts: [{ type: "volume", store: "db-data", target: PortablePath.make(mount), readOnly: false }],
    endpoints: [],
    connection: {
      family,
      port: PortNumber.make(port),
      creds: { user, password: "FixturePassword1!", database: "appdb" },
    },
  });
  const basePlan = identityPlan("db-app");
  return makeAppPlanFixture({
    ...basePlan,
    stores: [{ name: "db-data", kind: "data", scope: "service" }],
    services: { [db.name]: db },
    primaryService: basePlan.primaryService,
  });
};

const service = ServiceName.make(web.name);

/** Adds `custom`: a database with a connection but an author-owned image, so not a catalog candidate. */
const withAuthorOwnedDatabase = (plan: AppPlan): AppPlan => {
  const db = plan.services[service];
  if (db === undefined) throw new Error("Expected the fixture database");
  const custom = ServiceName.make("custom");
  return makeAppPlanFixture({
    ...plan,
    services: {
      ...plan.services,
      [custom]: makeServicePlanFixture({ ...db, name: custom, extensions: {}, mounts: [] }),
    },
    primaryService: plan.primaryService,
  });
};
const ownerKey = (plan: AppPlan) => routeOwnerFromPlan(plan).ownerKey;

const remembered = async (harness: ReturnType<typeof makeHarness>, plan: AppPlan) => {
  const record = await Effect.runPromise(
    readCredentialConvergenceFailures(harness.stateStore.service, ownerKey(plan)),
  );
  return record.kind === "known" ? [...record.services] : record.kind;
};

const recordFile = (harness: ReturnType<typeof makeHarness>, plan: AppPlan) =>
  [...harness.stateStore.snapshot().keys()].find((path) =>
    path.includes(`credential-convergence-failures/${ownerKey(plan)}`),
  );

/** Remembers a failed convergence for the database, or leaves an undecodable record in its place. */
const withFailedDatabase = async (
  plan: AppPlan,
  body: (harness: ReturnType<typeof makeHarness>) => Promise<void>,
  record: "failed" | "corrupt" = "failed",
) => {
  const harness = makeHarness({ plannedApp: plan, appliedPlans: [plan] });
  try {
    await Effect.runPromise(
      recordCredentialConvergence(
        harness.stateStore.service,
        ownerKey(plan),
        [{ service, outcome: "failed" }],
        [],
      ),
    );
    const file = recordFile(harness, plan);
    if (file === undefined) throw new Error("Expected the retry record");
    if (record === "corrupt")
      await Effect.runPromise(harness.stateStore.writeRaw(AbsolutePath.make(file), "garbage\n"));
    await body(harness);
  } finally {
    await rm(harness.userDataRoot, { recursive: true, force: true });
  }
};

const reconcile = (
  harness: ReturnType<typeof makeHarness>,
  plan: AppPlan,
  request: { readonly apply: boolean; readonly execStream: RuntimeProviderShape["execStream"] },
  warnings?: ReturnType<typeof makeCommandWarnings>,
  userDataRoot = harness.userDataRoot,
) => {
  const physical = {
    nativeName: "db-data",
    ownerRoot: plan.root,
    generation: "fixture-generation",
    coordinationKey: "fixture-volume-key",
    origin: "created" as const,
  };
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: String(plan.provider),
    capabilities: { ...TestRuntimeProvider.capabilities, serviceExec: true },
    inspect: () =>
      Effect.succeed({
        app: plan.id,
        appRoot: plan.root,
        providerId: plan.provider,
        service,
        containerId: "native-db",
        status: "running" as const,
        publications: { status: "unknown" as const },
      }),
    observeBoundVolume: () => Effect.succeed({ ref: { app: plan.id, store: "db-data" }, identity: physical }),
    execStream: request.execStream,
  };
  const registry = makeTestRuntimeProviderRegistry({
    resolveAppliedPlan: () => Effect.succeed(plan),
    readAppliedPlanStrict: () => Effect.succeed(plan),
    select: () => Effect.succeed(provider),
  });
  const { landofile } = identityTarget(plan);
  if (landofile === undefined) throw new Error("Expected the fixture Landofile");
  const dependencies = Layer.mergeAll(
    harness.layer,
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(UserAppResolver, {
      current: Effect.succeed(landofile),
      load: () => Effect.succeed(landofile),
    }),
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot })),
  );
  const effect = Effect.flatMap(DatabaseCredentialConvergence, (convergence) =>
    convergence.reconcile({ root: plan.root, service, apply: request.apply }),
  ).pipe(Effect.provide(credentialConvergence.pipe(Layer.provide(dependencies))));
  return Effect.runPromise(
    warnings === undefined ? effect : effect.pipe(Effect.provideService(CommandWarnings, warnings)),
  );
};

test.each([
  ["unscoped", false, "failed", []],
  ["provider-scoped", true, "failed", [service]],
  ["unscoped", false, "corrupt", []],
] as const)("%s destroy and a %s retry record", async (_label, scoped, record, after) => {
  const plan = databasePlan("postgres");
  await withFailedDatabase(
    plan,
    async (harness) => {
      // When: teardown removes the database container
      const result = await Effect.runPromise(
        destroyApp(scoped ? { providerId: plan.provider } : {}, identityTarget(plan)).pipe(
          Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
          Effect.provide(harness.layer),
        ),
      );
      // Then: only an unscoped destroy forgets it, even when it cannot be decoded; another
      // provider may still run the database
      expect(result.outcome).toBe("destroyed");
      expect(await remembered(harness, plan)).toEqual([...after]);
      expect(recordFile(harness, plan) === undefined).toBe(after.length === 0);
    },
    record,
  );
});

test.each(["failed", "corrupt"] as const)(
  "db:creds:apply clears a %s retry record once the database matches",
  async (record) => {
    // A corrupt record is rebuilt from catalog candidates only; `custom` is never pending.
    const plan = withAuthorOwnedDatabase(databasePlan("postgres"));
    await withFailedDatabase(
      plan,
      async (harness) => {
        const preview = await reconcile(harness, plan, {
          apply: false,
          execStream: () =>
            Stream.make(
              { kind: "stdout" as const, chunk: new TextEncoder().encode("lando-matched\n") },
              { exitCode: 0 },
            ),
        });

        expect(preview).toMatchObject({ service, outcome: "already-matched" });
        expect(await remembered(harness, plan)).toEqual([]);
        expect(recordFile(harness, plan)).toBeUndefined();
      },
      record,
    );
  },
);

test("db:creds:apply --yes clears a remembered convergence failure after applying the changes", async () => {
  const plan = databasePlan("mssql");
  await withFailedDatabase(plan, async (harness) => {
    const state = { databaseExists: false };
    const execStream = mssqlExec(state);

    // A preview changes nothing, so the failure stays remembered.
    expect(await reconcile(harness, plan, { apply: false, execStream })).toMatchObject({
      outcome: "planned",
      changedMembers: ["database"],
    });
    expect(await remembered(harness, plan)).toEqual([service]);

    expect(await reconcile(harness, plan, { apply: true, execStream })).toMatchObject({
      outcome: "applied",
      changedMembers: ["database"],
    });
    expect(state.databaseExists).toBe(true);
    expect(await remembered(harness, plan)).toEqual([]);
  });
});

test.skipIf(process.platform === "win32")(
  "db:creds:apply reports a refused database admin seed root with its reason and remedy",
  async () => {
    const plan = databasePlan("mssql");
    const harness = makeHarness({ plannedApp: plan, appliedPlans: [plan] });
    try {
      await chmod(harness.userDataRoot, 0o777);
      const warnings = makeCommandWarnings();
      await reconcile(
        harness,
        plan,
        { apply: false, execStream: mssqlExec({ databaseExists: true }) },
        warnings,
      );
      const notices = await Effect.runPromise(warnings.list);
      expect(notices).toMatchObject([
        {
          code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
          context: { reason: "world-writable", path: harness.userDataRoot },
        },
      ]);
      expect(notices[0]?.remediation).toContain(`chmod o-w '${harness.userDataRoot}'`);
      expect(notices[0]?.remediation).not.toContain("Do not replace an existing seed.");
    } finally {
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "db:creds:apply does not warn when a read-only probe finds no seed",
  async () => {
    const plan = databasePlan("mssql");
    const harness = makeHarness({ plannedApp: plan, appliedPlans: [plan] });
    try {
      const warnings = makeCommandWarnings();
      await reconcile(
        harness,
        plan,
        { apply: false, execStream: mssqlExec({ databaseExists: true }) },
        warnings,
      );
      expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).not.toContain(
        "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
      );
    } finally {
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

const temp = safeTempBase();

const withSeedRoot = async (
  unsafeAncestor: boolean,
  body: (root: string, parent: string) => Promise<void>,
) => {
  const base = await temp.mkdtemp("lando-reconcile-seed-");
  const parent = join(base, "parent");
  const root = join(parent, "data");
  try {
    await mkdir(parent, { mode: 0o700 });
    await chmod(parent, unsafeAncestor ? 0o777 : 0o700);
    await mkdir(root, { mode: 0o700 });
    const file = databaseAdminSeedPath(root);
    await mkdir(join(root, "db-admin"), { mode: 0o700 });
    await writeFile(file, `${Buffer.alloc(32, 15).toString("base64url")}\n`, { mode: 0o600 });
    await body(root, parent);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
};

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined).each([false, true] as const)(
  "db:creds:apply preview (%s) refuses adopting lando_admin from a seed under an unsafe ancestor",
  async (apply) => {
    const plan = databasePlan("mssql");
    await withSeedRoot(true, async (userDataRoot, parent) => {
      const harness = makeHarness({ plannedApp: plan, appliedPlans: [plan] });
      try {
        const warnings = makeCommandWarnings();
        const state: { databaseExists: boolean; adopted?: string } = { databaseExists: false };
        const result = await reconcile(
          harness,
          plan,
          { apply, execStream: mssqlExec(state) },
          warnings,
          userDataRoot,
        );
        expect(result.outcome).toBe(apply ? "applied" : "planned");
        expect(result.adminAdoption).toBeUndefined();
        expect(state.adopted).toBeUndefined();
        const resolvedParent = await realpath(parent);
        const notices = await Effect.runPromise(warnings.list);
        expect(notices).toMatchObject([
          {
            code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
            context: { reason: "world-writable", path: resolvedParent },
          },
        ]);
        expect(notices[0]?.remediation).toContain(`chmod o-w '${resolvedParent}'`);
        expect(notices[0]?.remediation).toContain("Do not replace an existing seed.");
      } finally {
        await rm(harness.userDataRoot, { recursive: true, force: true });
      }
    });
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "db:creds:apply preview adopts lando_admin from a seed under a safe ancestor",
  async () => {
    const plan = databasePlan("mssql");
    await withSeedRoot(false, async (userDataRoot) => {
      const harness = makeHarness({ plannedApp: plan, appliedPlans: [plan] });
      try {
        const warnings = makeCommandWarnings();
        const state = { databaseExists: false };
        const result = await reconcile(
          harness,
          plan,
          { apply: false, execStream: mssqlExec(state) },
          warnings,
          userDataRoot,
        );
        expect(result).toMatchObject({ outcome: "planned", adminAdoption: true });
        expect(result.changedMembers).toContain("database");
        expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).not.toContain(
          "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
        );
      } finally {
        await rm(harness.userDataRoot, { recursive: true, force: true });
      }
    });
  },
);
