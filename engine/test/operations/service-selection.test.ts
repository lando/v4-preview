import { describe, expect, test } from "bun:test";
import {
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  CLONED_SERVICE_PROVENANCE_KEY,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  type DataStorePlan,
  type MountPlan,
  PortablePath,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import {
  selectInfoPlan,
  selectRebuildPlan,
  selectRestartPlan,
} from "../../src/operations/service-selection.ts";
import { plan, web } from "./start-progress-topology-support.ts";

const service = (
  name: string,
  extras: Pick<Partial<ServicePlan>, "dependsOn" | "provenance" | "mounts" | "extensions"> = {},
): ServicePlan =>
  makeServicePlanFixture({
    ...web,
    name: ServiceName.make(name),
    endpoints: [],
    mounts: extras.mounts ?? [],
    dependsOn: extras.dependsOn ?? [],
    extensions: extras.extensions ?? {},
    ...(extras.provenance === undefined ? {} : { provenance: extras.provenance }),
  });
const startedAfter = (parent: string) => [
  { service: ServiceName.make(parent), condition: "service_started" as const, required: true },
];
const preparedBy = (job: string) => [
  {
    service: ServiceName.make(job),
    condition: "service_completed_successfully" as const,
    required: true,
  },
];
const companionOf = (parent: string): Partial<ServicePlan> => ({
  provenance: { [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "schedule", from: parent } },
  dependsOn: startedAfter(parent),
});
const placedAt = (store: string, target: string): MountPlan => ({
  type: "volume",
  store,
  target: PortablePath.make(target),
  readOnly: false,
  origin: "service",
});
const store = (
  name: string,
  scope: DataStorePlan["scope"],
  kind: DataStorePlan["kind"] = "data",
): DataStorePlan => ({ name, scope, kind });

const cache = service("cache", { mounts: [placedAt("app-cache", "/cache")] });
const db = service("db", { mounts: [placedAt("db-data", "/var/lib/db")] });
const webService = service("web", {
  dependsOn: startedAfter("db"),
  mounts: [placedAt("web-data", "/var/www"), placedAt("app-cache", "/root/.npm")],
});
const pythonEnv = service("python-env", {
  mounts: [placedAt("venv-store", "/app/.venv"), placedAt("pip-cache", "/root/.cache/pip")],
  extensions: {
    [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "python", consumers: ["worker"] },
  },
});
const worker = service("worker", {
  dependsOn: preparedBy("python-env"),
  mounts: [placedAt("venv-store", "/app/.venv")],
});

const appPlan: AppPlan = makeAppPlanFixture({
  ...plan,
  services: Object.fromEntries(
    [
      cache,
      db,
      service("db-scheduler", { ...companionOf("db"), mounts: [placedAt("db-data", "/var/lib/db")] }),
      webService,
      service("web-scheduler", {
        ...companionOf("web"),
        mounts: [placedAt("web-data", "/var/www"), placedAt("app-cache", "/root/.npm")],
      }),
      pythonEnv,
      worker,
    ].map((entry) => [entry.name, entry]),
  ),
  stores: [
    store("app-cache", "global", "cache"),
    store("db-data", "service"),
    store("pip-cache", "global", "cache"),
    store("venv-store", "app"),
    store("web-data", "service"),
  ],
  primaryService: plan.primaryService,
});

const selected = (names: ReadonlyArray<string>) =>
  Effect.runSync(
    selectRebuildPlan(
      appPlan,
      names.map((name) => ServiceName.make(name)),
    ),
  );

const storeNames = (selectedPlan: AppPlan) => selectedPlan.stores.map(({ name }) => name).toSorted();

describe("selectRebuildPlan", () => {
  test("adds the companions of selected prerequisites, in dependency order", () => {
    const names = Object.keys(selected(["web"]).services);
    expect(names.toSorted()).toEqual(["db", "db-scheduler", "web", "web-scheduler"]);
    expect(names.indexOf("db")).toBeLessThan(names.indexOf("web"));
    expect(names.indexOf("db")).toBeLessThan(names.indexOf("db-scheduler"));
  });

  test("a selected companion brings its parent and the parent's prerequisites", () => {
    expect(Object.keys(selected(["web-scheduler"]).services).toSorted()).toEqual([
      "db",
      "db-scheduler",
      "web",
      "web-scheduler",
    ]);
  });

  test("selecting a recorded selection again returns the same services", () => {
    const first = Object.keys(selected(["db"]).services);
    expect(Object.keys(selected(first).services)).toEqual(first);
  });
});

describe("selected stores", () => {
  test("selectRebuildPlan keeps the stores of selected services and their dependencies only", () => {
    expect(storeNames(selected(["web"]))).toEqual(["app-cache", "db-data", "web-data"]);
  });

  test("selectRebuildPlan drops a global cache only an unselected service mounts", () => {
    expect(storeNames(selected(["db"]))).toEqual(["db-data"]);
  });

  test("selectRestartPlan keeps the stores its selected services and prepare jobs mount", () => {
    const selectedPlan = Effect.runSync(selectRestartPlan(appPlan, [ServiceName.make("worker")]));
    expect(storeNames(selectedPlan)).toEqual(["pip-cache", "venv-store"]);
  });

  const prepareJob = service("web-prepare", {
    mounts: [placedAt("web-data", "/var/www")],
    extensions: { [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer: "web", digest: "abc" } },
  });
  const preparedWeb = service("web", {
    dependsOn: [...startedAfter("db"), ...preparedBy("web-prepare")],
    mounts: [placedAt("web-data", "/var/www")],
  });
  const withPrepare = {
    ...appPlan,
    services: { ...appPlan.services, [preparedWeb.name]: preparedWeb, [prepareJob.name]: prepareJob },
  };

  test("selectRestartPlan brings the build.prepare job of a selected service", () => {
    // When
    const selectedPlan = Effect.runSync(selectRestartPlan(withPrepare, [ServiceName.make("web")]));

    // Then
    expect(Object.keys(selectedPlan.services).toSorted()).toEqual(["web", "web-prepare"]);
  });

  test.each(["restart", "rebuild"] as const)(
    "a %s of a build.prepare job alone brings the service it prepares",
    (operation) => {
      // When
      const select = operation === "restart" ? selectRestartPlan : selectRebuildPlan;
      const selectedPlan = Effect.runSync(select(withPrepare, [ServiceName.make("web-prepare")]));

      // Then
      expect(Object.keys(selectedPlan.services)).toContain("web");
      expect(Object.keys(selectedPlan.services)).toContain("web-prepare");
    },
  );

  test("selectInfoPlan keeps only the stores its selected services mount", () => {
    const selectedPlan = Effect.runSync(selectInfoPlan(appPlan, [ServiceName.make("web")]));
    expect(storeNames(selectedPlan)).toEqual(["app-cache", "web-data"]);
  });

  test("an unknown service names the services the app defines", () => {
    const twoServices = { ...appPlan, services: { [cache.name]: cache, [db.name]: db } };
    const error = Effect.runSync(Effect.flip(selectInfoPlan(twoServices, [ServiceName.make("nope")])));
    expect(error.remediation).toMatch(/\bcache\b/u);
    expect(error.remediation).toMatch(/\bdb\b/u);
  });

  test("an unknown service in an app without services asks for one instead of listing none", () => {
    const error = Effect.runSync(
      Effect.flip(selectInfoPlan({ ...appPlan, services: {} }, [ServiceName.make("web")])),
    );
    expect(error.remediation).toMatch(/\badd a service\b/iu);
    expect(error.remediation).not.toMatch(/\bchoose one of\b/iu);
  });
});
