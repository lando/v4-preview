import { expect, test } from "bun:test";
import {
  type AppPlan,
  BUILD_PREPARE_EXTENSION_KEY,
  type BindMountPlan,
  type DataStorePlan,
  PortablePath,
  type VolumeMountPlan,
} from "@lando/sdk/schema";
import { SERVICE_FEATURES_EXTENSION_KEY } from "../../src/planner/extensions.ts";
import { plan, web } from "./start-progress-topology-support.ts";
import { paths, runNotice, runTransition } from "./volume-transition-support.ts";

const bind = {
  type: "bind",
  source: plan.root,
  target: PortablePath.make("/app"),
  realization: "passthrough",
  readOnly: false,
} as const satisfies BindMountPlan;
const appMount = { ...bind, role: "app", excludes: ["vendor/bundle"] } as const;
const shadow = {
  type: "volume",
  origin: "derived",
  target: PortablePath.make("/app/vendor/bundle"),
  store: "web-bundle-shadow",
  readOnly: false,
} as const satisfies VolumeMountPlan;
const storage = { ...shadow, origin: "authored", store: "shared-gems" } as const;
const store = { name: storage.store, kind: "data", scope: "app" } as const;
const mounted = (volume: VolumeMountPlan, data: DataStorePlan): AppPlan => ({
  ...plan,
  stores: [data],
  services: { [web.name]: { ...web, mounts: [appMount, volume] } },
});
const previous = mounted(shadow, { name: shadow.store, kind: "data", scope: "service" });
const desired = mounted(storage, store);

test.each(paths)("%s warns once before apply when storage replaces an excluded directory", async (path) => {
  const { warnings, timeline } = await runTransition(path, previous, desired);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    code: "LANDO_DATA_VOLUME_NOT_CARRIED",
    context: { service: String(web.name), target: shadow.target, store: shadow.store },
    remediation: expect.any(String),
  });
  expect(warnings[0]?.body).toContain(shadow.store);
  expect(warnings[0]?.body).toContain(storage.store);
  expect(timeline).toEqual(["warn", "apply"]);
});

test.each([
  ["build.prepare", { [BUILD_PREPARE_EXTENSION_KEY]: { job: "web-prepare", digest: "abc" } }],
  [
    "build.app",
    {
      [SERVICE_FEATURES_EXTENSION_KEY]: {
        buildSteps: [{ id: "install", phase: "app", command: { command: ["bundle", "install"] } }],
      },
    },
  ],
] as const)("the replacement warns without reinstall advice with %s", async (_label, extensions) => {
  const warnings = await runNotice(previous, {
    ...desired,
    services: { [web.name]: { ...web, mounts: [appMount, storage], extensions } },
  });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.remediation).toBeUndefined();
});

test.each([
  ["the same store", mounted({ ...storage, store: shadow.store }, { ...store, name: shadow.store })],
  ["an authored cache", mounted(storage, { ...store, kind: "cache" })],
  ["a global store", mounted(storage, { ...store, scope: "global" })],
  ["a service-managed volume", mounted({ ...storage, origin: "service" }, store)],
] as const)("no shadow replacement notice for %s", async (_label, next) => {
  expect(await runNotice(previous, next)).toEqual([]);
});

test("a reset discarding the shadow suppresses its retention notice", async () => {
  expect(await runNotice(previous, desired, new Set([shadow.store]))).toEqual([]);
});

test("an exclude on a nested bind is not an app-mount shadow", async () => {
  const vendor = { ...bind, target: PortablePath.make("/app/vendor"), excludes: ["bundle"] };
  const mounts = [{ ...appMount, excludes: [] }, vendor, shadow];
  const applied = { ...previous, services: { [web.name]: { ...web, mounts } } };
  expect(await runNotice(applied, desired)).toEqual([]);
});
