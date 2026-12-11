import { describe, expect, test } from "bun:test";
import {
  AbsoluteContainerPath,
  AppId,
  type AppPlan,
  CLONED_SERVICE_PROVENANCE_KEY,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  type DataStorePlan,
  type DatabaseConnection,
  type MountPlan,
  PortNumber,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  type VolumeMountPlan,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Result } from "effect";
import {
  type StorageResetScope,
  type StorageResetSelection,
  rowMayHold,
  selectStorageReset,
} from "../../src/operations/storage-reset-selection.ts";
import { plan, web } from "./start-progress-topology-support.ts";

const service = (
  name: string,
  extras: Pick<Partial<ServicePlan>, "dependsOn" | "provenance" | "mounts" | "extensions" | "home"> = {},
): ServicePlan =>
  makeServicePlanFixture({
    ...web,
    name: ServiceName.make(name),
    endpoints: [],
    mounts: extras.mounts ?? [],
    dependsOn: extras.dependsOn ?? [],
    extensions: extras.extensions ?? {},
    ...(extras.provenance === undefined ? {} : { provenance: extras.provenance }),
    ...(extras.home === undefined ? {} : { home: extras.home }),
  });

/** The concrete service plan branch that carries a database connection instead of credentials. */
const withConnection = (entry: ServicePlan, connection: DatabaseConnection): ServicePlan => {
  const { sqlite: _sqlite, nonSqlCreds: _nonSqlCreds, connection: _connection, ...plain } = entry;
  return makeServicePlanFixture({ ...plain, connection });
};
const placedAt = (
  store: string,
  target: string,
  origin: "authored" | "service" | "derived" = "service",
): VolumeMountPlan => ({
  type: "volume",
  store,
  target: PortablePath.make(target),
  readOnly: false,
  origin,
});
const subpathAt = (store: string, target: string, subpath: string): VolumeMountPlan => ({
  ...placedAt(store, target),
  subpath,
});
const bindAt = (target: string): MountPlan => ({
  type: "bind",
  source: `/host${target}`,
  target: PortablePath.make(target),
  readOnly: false,
  realization: "passthrough",
  origin: "authored",
});
const tmpfsAt = (target: string): MountPlan => ({
  type: "tmpfs",
  target: PortablePath.make(target),
  readOnly: false,
  origin: "authored",
});
const store = (
  name: string,
  scope: DataStorePlan["scope"],
  kind: DataStorePlan["kind"] = "data",
): DataStorePlan => ({ name, scope, kind });
const startedAfter = (dependency: string) => [
  { service: ServiceName.make(dependency), condition: "service_started" as const, required: true },
];
const preparedBy = (job: string) => [
  {
    service: ServiceName.make(job),
    condition: "service_completed_successfully" as const,
    required: true,
  },
];
const companionOf = (parent: string): Required<Pick<ServicePlan, "provenance" | "dependsOn">> => ({
  provenance: { [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "schedule", from: parent } },
  dependsOn: startedAfter(parent),
});
const appPlan = (services: ReadonlyArray<ServicePlan>, stores: ReadonlyArray<DataStorePlan>): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: Object.fromEntries(services.map((entry) => [entry.name, entry])),
    stores,
    primaryService: plan.primaryService,
  });

// db owns a catalog data volume with a scheduled companion; the cache service owns an unrelated
// store; web owns a data volume, a persisted home, an exclude shadow, and a subpath mount, and
// shares an app store, a cache, and a dependency environment with worker.
const db = withConnection(service("db", { mounts: [placedAt("db-data", "/var/lib/mysql")] }), {
  family: "mysql",
  port: PortNumber.make(3306),
  creds: { user: "lando", database: "app", password: "lando" },
});
const dbCompanion = service("db-scheduler", {
  ...companionOf("db"),
  mounts: [placedAt("db-data", "/var/lib/mysql")],
});
const cache = service("cache", { mounts: [placedAt("redis-data", "/data")] });
const pythonEnv = service("python-env", {
  provenance: companionOf("web").provenance,
  extensions: {
    [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "python", consumers: ["web", "worker"] },
  },
  mounts: [placedAt("venv-store", "/app/.venv")],
});
const webService = service("web", {
  dependsOn: preparedBy("python-env"),
  mounts: [
    placedAt("web-data", "/var/www"),
    placedAt("npm-cache", "/root/.npm"),
    { ...placedAt("web-home", "/home/lando", "derived") },
    placedAt("shared-data", "/shared"),
    placedAt("web-node_modules", "/var/www/node_modules", "derived"),
    subpathAt("assets", "/assets", "public"),
    placedAt("venv-store", "/app/.venv"),
    bindAt("/src"),
    tmpfsAt("/tmp"),
  ],
  home: { state: "persisted", target: AbsoluteContainerPath.make("/home/lando"), store: "web-home" },
});
const worker = service("worker", {
  dependsOn: preparedBy("python-env"),
  mounts: [placedAt("shared-data", "/shared"), placedAt("venv-store", "/app/.venv")],
});
const richPlan = appPlan(
  [db, dbCompanion, cache, pythonEnv, webService, worker],
  [
    store("db-data", "service"),
    store("redis-data", "service"),
    store("venv-store", "app"),
    store("web-data", "service"),
    store("npm-cache", "global", "cache"),
    store("web-home", "service"),
    store("shared-data", "service"),
    store("web-node_modules", "service"),
    store("assets", "service"),
  ],
);

const select = (
  source: AppPlan,
  services: ReadonlyArray<string>,
  scope: StorageResetScope = { kind: "service" },
) => selectStorageReset(source, { services: services.map((name) => ServiceName.make(name)), scope });

const selection = (
  source: AppPlan,
  services: ReadonlyArray<string>,
  scope: StorageResetScope = { kind: "service" },
): StorageResetSelection => {
  const result = select(source, services, scope);
  if (Result.isFailure(result))
    throw new TypeError(`expected a selection, got ${result.failure.reason}: ${result.failure.message}`);
  return result.success;
};

const refusal = (
  source: AppPlan,
  services: ReadonlyArray<string>,
  scope: StorageResetScope = { kind: "service" },
) => {
  const result = select(source, services, scope);
  if (Result.isSuccess(result)) throw new TypeError("expected the selection to be refused");
  return result.failure;
};

const resetNames = (selected: StorageResetSelection) =>
  selected.reset.map((entry) => entry.store.name).sort();
const keptEntries = (selected: StorageResetSelection) =>
  selected.kept.map((entry) => ({
    store: entry.store.name,
    ...(entry.disposition === "protected" ? { reason: entry.reason } : { disposition: entry.disposition }),
  }));
const servicesOf = (selected: StorageResetSelection, storeName: string) =>
  selected.reset
    .find((entry) => entry.store.name === storeName)
    ?.mounts.map((mount) => String(mount.service))
    .sort();

describe("selectStorageReset boolean selection", () => {
  test("resets only the named service's data store and never an unrelated service's store", () => {
    // Given db owns a data store, a scheduled companion shares it, and cache owns another store.
    // When only db is named.
    const selected = selection(richPlan, ["db"]);
    // Then db's store is reset once and cache's store appears nowhere in the result.
    expect(resetNames(selected)).toEqual(["db-data"]);
    expect(keptEntries(selected)).toEqual([]);
    expect(JSON.stringify(selected)).not.toContain("redis-data");
  });

  test("the highest-priority protection across every named mount decides the kept reason", () => {
    // Given one store mounted whole by a named service and shared with a non-named one, and also
    // mounted as a subpath by another named service.
    const sharedBeforeSubpath = appPlan(
      [
        service("web", { mounts: [placedAt("blob", "/blob")] }),
        service("worker", { mounts: [placedAt("blob", "/blob")] }),
        service("db", {
          mounts: [subpathAt("blob", "/blob/private", "private"), placedAt("db-data", "/var/lib/db")],
        }),
      ],
      [store("blob", "app"), store("db-data", "service")],
    );
    // When both named services are named.
    const selected = selection(sharedBeforeSubpath, ["web", "db"]);
    // Then the store is kept for the stronger subpath reason, not the first protected mount.
    expect(resetNames(selected)).toEqual(["db-data"]);
    expect(keptEntries(selected)).toEqual([{ store: "blob", reason: "subpath" }]);
  });

  test("keeps a persisted home, a global cache, and a subpath mount", () => {
    // Given web mounts a resettable data store beside a home, a cache, and a subpath mount.
    // When web is named.
    const selected = selection(richPlan, ["web"]);
    // Then each protected mount is kept with its reason and only resettable stores are reset.
    expect(keptEntries(selected)).toEqual(
      expect.arrayContaining([
        { store: "web-home", reason: "home" },
        { store: "npm-cache", reason: "cache" },
        { store: "assets", reason: "subpath" },
      ]),
    );
    expect(resetNames(selected)).toContain("web-data");
    expect(resetNames(selected)).not.toContain("web-home");
    expect(resetNames(selected)).not.toContain("npm-cache");
    expect(resetNames(selected)).not.toContain("assets");
  });

  test("resets an exclude shadow under its own store with role shadow", () => {
    // Given web's node_modules is a Lando-derived volume shadow of the app bind.
    // When web is named.
    const shadow = selection(richPlan, ["web"]).reset.find(
      (entry) => entry.store.name === "web-node_modules",
    );
    // Then that shadow store is reset and reports the shadow role.
    expect(shadow?.role).toBe("shadow");
  });

  test("keeps a store two services mount shared until both services are named", () => {
    // Given web and worker both mount one service-scoped store.
    // When only web is named.
    const oneNamed = selection(richPlan, ["web"]);
    expect(keptEntries(oneNamed)).toContainEqual({ store: "shared-data", reason: "shared" });
    expect(resetNames(oneNamed)).not.toContain("shared-data");
    // When both are named.
    const bothNamed = selection(richPlan, ["web", "worker"]);
    // Then the store is reset once and lists both consumers.
    expect(bothNamed.reset.filter((entry) => entry.store.name === "shared-data")).toHaveLength(1);
    expect(servicesOf(bothNamed, "shared-data")).toEqual(["web", "worker"]);
    expect(keptEntries(bothNamed)).not.toContainEqual({ store: "shared-data", reason: "shared" });
  });

  test("resets a dependency environment only when every consumer is named", () => {
    // Given web and worker consume one prepared python environment.
    // When only web is named.
    const oneNamed = selection(richPlan, ["web"]);
    expect(keptEntries(oneNamed)).toContainEqual({ store: "venv-store", reason: "shared" });
    expect(resetNames(oneNamed)).not.toContain("venv-store");
    // When both consumers are named.
    const bothNamed = selection(richPlan, ["web", "worker"]);
    const environment = bothNamed.reset.find((entry) => entry.store.name === "venv-store");
    // Then the environment is reset with its dependency-environment role, every consumer and the
    // prepare job mount it, and only the prepare job is recreated beyond the named consumers.
    expect(environment?.role).toBe("dependency-environment");
    expect(environment?.mounts.map((mount) => String(mount.service)).sort()).toEqual([
      "python-env",
      "web",
      "worker",
    ]);
    expect(bothNamed.holders.map(String)).toEqual(["python-env", "web", "worker"]);
    expect(bothNamed.recreated.map(String)).toEqual(["python-env"]);
  });

  test("resets a single consumer's dependency environment without another service owning it", () => {
    // Given one python consumer and its prepare job, which shares the environment it prepares.
    const solo = appPlan(
      [
        service("web", {
          dependsOn: preparedBy("python-env"),
          mounts: [placedAt("venv-store", "/app/.venv")],
        }),
        service("python-env", {
          provenance: companionOf("web").provenance,
          extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "python", consumers: ["web"] } },
          mounts: [placedAt("venv-store", "/app/.venv")],
        }),
      ],
      [store("venv-store", "app")],
    );
    // When the consumer is named.
    const selected = selection(solo, ["web"]);
    // Then the environment is reset, not shared by its own prepare job, and that job is recreated.
    const environment = selected.reset[0];
    expect(environment?.store.name).toBe("venv-store");
    expect(environment?.role).toBe("dependency-environment");
    expect(selected.holders.map(String)).toEqual(["python-env", "web"]);
    expect(selected.recreated.map(String)).toEqual(["python-env"]);
  });

  test("keeps a dependency environment shared when the prepare job's first consumer is not named", () => {
    // Given two consumers whose prepare job records web as its first consumer.
    const shared = appPlan(
      [
        service("web", {
          dependsOn: preparedBy("python-env"),
          mounts: [placedAt("venv-store", "/app/.venv")],
        }),
        service("worker", {
          dependsOn: preparedBy("python-env"),
          mounts: [placedAt("venv-store", "/app/.venv"), placedAt("worker-data", "/var/worker")],
        }),
        service("python-env", {
          provenance: companionOf("web").provenance,
          extensions: {
            [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "python", consumers: ["web", "worker"] },
          },
          mounts: [placedAt("venv-store", "/app/.venv")],
        }),
      ],
      [store("venv-store", "app"), store("worker-data", "service")],
    );
    // When only worker, which is not the recorded first consumer, is named.
    const selected = selection(shared, ["worker"]);
    // Then web still owns the store, so the environment stays shared.
    expect(keptEntries(selected)).toContainEqual({ store: "venv-store", reason: "shared" });
    expect(resetNames(selected)).toEqual(["worker-data"]);
  });

  test("resets the parent's stored data and recreated the scheduled companion", () => {
    // Given db's scheduled companion mounts the same data store.
    // When db is named.
    const selected = selection(richPlan, ["db"]);
    // Then the clone is a holder and is recreated with the parent.
    expect(selected.holders.map(String).sort()).toEqual(["db", "db-scheduler"]);
    expect(selected.recreated.map(String)).toEqual(["db-scheduler"]);
  });

  test("names the catalog database service whose data mount is reset", () => {
    // Given db's connection resolves a catalog data mount.
    // When db is named with and without its scheduled companion present.
    const withoutClone = appPlan([db], [store("db-data", "service")]);
    const withClone = appPlan([db, dbCompanion], [store("db-data", "service")]);
    // Then the reset carries the service to name in the export hint in both plans.
    expect(selection(withoutClone, ["db"]).reset[0]?.databases).toEqual([db.name]);
    expect(selection(withClone, ["db"]).reset[0]?.databases).toEqual([db.name]);
  });

  test("refuses a reset with no named service", () => {
    // When nothing is named.
    const failure = refusal(richPlan, []);
    // Then the refusal names the required flag and the whole-app alternative.
    expect(failure.reason).toBe("selection-required");
    expect(failure.remediation).toContain("lando storage:reset -s <service>");
    expect(failure.remediation).toContain("destroy --volumes");
  });

  test("refuses a reset when the named service has no resettable storage", () => {
    // Given a service with no volume mount at all.
    const empty = appPlan([service("web")], []);
    // When it is named.
    const failure = refusal(empty, ["web"]);
    // Then the refusal says there is nothing to reset.
    expect(failure.reason).toBe("nothing-to-reset");
  });
});

describe("selectStorageReset target selection", () => {
  const targets = (path: string, ...rest: string[]): StorageResetScope => ({
    kind: "targets",
    targets: [path, ...rest],
  });

  test("resets a shared dependency environment at its path and recreates its other consumers", () => {
    // Given web and worker share the python environment at /app/.venv.
    // When that path is targeted with only web named.
    const selected = selection(richPlan, ["web"], targets("/app/.venv"));
    // Then only the environment is reset and its other consumers and prepare job are recreated.
    expect(resetNames(selected)).toEqual(["venv-store"]);
    expect(selected.reset[0]?.role).toBe("dependency-environment");
    expect(selected.recreated.map(String)).toEqual(["python-env", "worker"]);
  });

  test("discloses the prerequisites of services added to the relaunch by a shared reset", () => {
    const shared = appPlan(
      [
        service("web", { mounts: [placedAt("shared", "/data")] }),
        service("worker", { mounts: [placedAt("shared", "/data")], dependsOn: startedAfter("queue") }),
        service("queue"),
      ],
      [store("shared", "app")],
    );
    const selected = selection(shared, ["web"], targets("/data"));
    expect(selected.holders.map(String)).toEqual(["web", "worker"]);
    expect(selected.recreated.map(String)).toEqual(["worker"]);
    expect(selected.startScope).toEqual({
      services: [ServiceName.make("web"), ServiceName.make("queue"), ServiceName.make("worker")],
      mayReplaceDriftedContainers: true,
      mayDiscardAnonymousVolumes: true,
    });
  });

  test("names the database to export even when resetting an app-scoped store from another service", () => {
    const shared = appPlan(
      [db, service("web", { mounts: [placedAt("db-data", "/data")] })],
      [store("db-data", "app")],
    );
    expect(selection(shared, ["web"], targets("/data")).reset[0]).toMatchObject({
      databases: [db.name],
      databaseFamily: "mysql",
    });
  });

  test("resets a persisted home at its path and keeps every other mount not-targeted", () => {
    // Given web mounts a persisted home at /home/lando.
    // When that path is targeted.
    const selected = selection(richPlan, ["web"], targets("/home/lando"));
    // Then the home store is reset with role home and the other volumes are not targeted.
    expect(resetNames(selected)).toEqual(["web-home"]);
    expect(selected.reset[0]?.role).toBe("home");
    expect(keptEntries(selected)).toContainEqual({ store: "web-data", disposition: "not-targeted" });
    expect(keptEntries(selected)).toContainEqual({ store: "assets", disposition: "not-targeted" });
  });

  test("refuses a nested path and names the volume target that covers it", () => {
    // When a path inside the dependency environment mount is targeted.
    const failure = refusal(richPlan, ["web"], targets("/app/.venv/lib"));
    // Then the refusal names the covering target and lists the named services' volume targets.
    expect(failure.reason).toBe("target-not-mounted");
    expect(failure.message).toContain("/app/.venv");
    expect(failure.message).toContain("/var/www");
    expect(failure.remediation).toContain("lando storage:reset -s web --path /app/.venv");
  });

  test("refuses a path no named service mounts", () => {
    // When an unrelated path is targeted.
    const failure = refusal(richPlan, ["web"], targets("/nope"));
    // Then the refusal lists the volume targets a caller can choose.
    expect(failure.reason).toBe("target-not-mounted");
    expect(failure.message).toContain("Volume targets of web:");
    expect(failure.message).toContain("/shared");
  });

  test("refuses a subpath mount, a cache, a bind, and a tmpfs at their paths", () => {
    // Given web mounts each of those at a distinct path.
    // Then every one is refused as not resettable rather than deleting the wrong storage.
    for (const [path, expected] of [
      ["/assets", "subpath"],
      ["/root/.npm", "cache"],
      ["/src", "bind"],
      ["/tmp", "tmpfs"],
    ] as const) {
      const failure = refusal(richPlan, ["web"], targets(path));
      expect(failure.reason).toBe("target-not-resettable");
      expect(failure.target).toBe(path);
      expect(failure.message).toContain(expected);
    }
  });

  test("refuses a relative destination", () => {
    // When a path is not an absolute container destination.
    const failure = refusal(richPlan, ["web"], targets("app/.venv"));
    // Then the refusal explains the destination rule.
    expect(failure.reason).toBe("target-not-resettable");
    expect(failure.message).toContain("absolute path");
  });
});

const row = (
  name: string,
  extras: {
    readonly containerId?: string;
    readonly nativeName?: string;
    readonly mounts?: NonNullable<ServiceRuntimeInfo["mounts"]>;
  } = {},
): ServiceRuntimeInfo => ({
  app: AppId.make("test-start"),
  service: ServiceName.make(name),
  providerId: ProviderId.make("lando"),
  publications: { status: "unknown" },
  status: "running",
  ...(extras.containerId === undefined ? {} : { containerId: extras.containerId }),
  ...(extras.nativeName === undefined ? {} : { nativeName: extras.nativeName }),
  ...(extras.mounts === undefined ? {} : { mounts: extras.mounts }),
});

describe("rowMayHold", () => {
  const stores = new Set(["db-data"]);
  const applied = appPlan(
    [service("db", { mounts: [placedAt("db-data", "/var/lib/mysql")] }), service("cache")],
    [store("db-data", "service")],
  );

  test("observed mounts decide when the container's mount table is present", () => {
    // Given a container whose mount table proves it holds the store.
    const holder = row("cache", {
      mounts: { status: "present", mounts: [{ type: "volume", target: "/data", source: "db-data" }] },
    });
    expect(rowMayHold(holder, [holder], applied, stores)).toBe("holds");
    // And one whose mount table proves it does not.
    const clear = row("cache", {
      mounts: { status: "present", mounts: [{ type: "volume", target: "/data", source: "redis-data" }] },
    });
    expect(rowMayHold(clear, [clear], applied, stores)).toBe("clear");
  });

  test("without mounts the applied plan decides for the only row of a recorded service", () => {
    // Given db is recorded in the applied plan and mounts the store, with no mount observation.
    const holder = row("db");
    expect(rowMayHold(holder, [holder], applied, stores)).toBe("holds");
    // Given a recorded service that does not mount the store.
    const clear = row("cache");
    expect(rowMayHold(clear, [clear], applied, stores)).toBe("clear");
  });

  test("an incomplete mount table is unverified, never a cleared holder", () => {
    // Given a present table whose volume mount lacks its native name.
    const unnamed = row("cache", {
      mounts: { status: "present", mounts: [{ type: "volume", target: "/data" }] },
    });
    expect(rowMayHold(unnamed, [unnamed], applied, stores)).toBe("unverified");
    // And one whose mount kind is unknown.
    const unknownKind = row("cache", {
      mounts: { status: "present", mounts: [{ type: "unknown", target: "/data" }] },
    });
    expect(rowMayHold(unknownKind, [unknownKind], applied, stores)).toBe("unverified");
    // A complete table that names other volumes is still clear.
    const clear = row("cache", {
      mounts: {
        status: "present",
        mounts: [
          { type: "volume", target: "/data", source: "redis-data" },
          { type: "bind", target: "/src", source: "/host/src" },
        ],
      },
    });
    expect(rowMayHold(clear, [clear], applied, stores)).toBe("clear");
  });

  test("a stale-named row is not described by the applied plan", () => {
    // Given the only row of a recorded service runs under another container name.
    const stale = row("db", { nativeName: "lando-test-start--db--old" });
    expect(rowMayHold(stale, [stale], applied, stores)).toBe("unverified");
    // And the row the applied plan actually derives.
    const current = row("db", { nativeName: "lando-test-start--db" });
    expect(rowMayHold(current, [current], applied, stores)).toBe("holds");
  });

  test("a second row of the same service or a service no plan records is unverified", () => {
    // Given two live rows of one recorded service.
    const first = row("db");
    const second = row("db", { containerId: "other" });
    expect(rowMayHold(first, [first, second], applied, stores)).toBe("unverified");
    // Given a service neither plan records.
    const unknown = row("stray");
    expect(rowMayHold(unknown, [unknown], applied, stores)).toBe("unverified");
  });
});
