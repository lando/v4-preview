import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedCreateSettings } from "@lando/container-runtime/create-fingerprint";
import { LandofileShape, type ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-changed-settings-"));
  await Bun.write(join(root, "app.env"), "FROM_FILE=one\n");
});
afterAll(() => rm(root, { recursive: true, force: true }));

type Config = Partial<typeof ServiceConfig.Encoded>;
const plan = async (web: Config, name = "web") => {
  const app = await Effect.runPromise(
    planWithCapabilities(
      literalTestLandofile(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "changed-settings",
          runtime: 4,
          services: {
            web: { type: "node:22", command: "serve", ...web },
            ...(name === "worker" ? { worker: { from: "web", command: "work" } } : {}),
          },
        }),
        root,
      ),
      TestRuntimeProvider.capabilities,
    ).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.merge(pathsServiceLayer(), BunFileSystem.layer))),
      ),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );
  const service = app.services[ServiceName.make(name)];
  if (service === undefined) throw new Error(`${name} was not planned`);
  return { plan: app, service };
};
const variablesChanged = async (previous: Config, desired: Config, name?: string) => {
  const [before, after] = [await plan(previous, name), await plan(desired, name)];
  const [old, now] = [before.service.environment, after.service.environment];
  return {
    planned: Object.keys({ ...old, ...now }).filter((key) => old[key] !== now[key]),
    named: changedCreateSettings(before, after).filter((setting) => setting.startsWith("environment.")),
  };
};

const PYTHON: Config = { type: "python:3.12", build: { prepare: "make assets" } };

test.each([
  ["a service", "web", {}],
  ["a service created with from", "worker", {}],
  ["a build.prepare job", "web-prepare", PYTHON],
  ["a dependency install", "python-env", PYTHON],
] as const)("a variable set for %s is named when added, changed, or removed", async (_label, name, base) => {
  const { named } = await variablesChanged(
    { ...base, environment: { CHANGED: "old", GONE: "x", KEPT: "x" } },
    { ...base, environment: { CHANGED: "new", KEPT: "x" }, env_file: ["app.env"] },
    name,
  );
  expect(named.toSorted()).toEqual(["environment.CHANGED", "environment.FROM_FILE", "environment.GONE"]);
});

test("a variable the service points at Lando's certificates is still its own", async () => {
  const { named } = await variablesChanged(
    { environment: { APP_CERT: "/etc/lando/certs/leaf/web.crt" } },
    { environment: { APP_CERT: "/etc/lando/certs/leaf/web.key" } },
  );
  expect(named).toEqual(["environment.APP_CERT"]);
});

test("a variable Lando derives from another setting is not named", async () => {
  const { planned, named } = await variablesChanged(
    { port: 3000, appMount: { target: "/srv" } },
    { port: 4000, appMount: { target: "/code" } },
  );
  expect(planned).toContain("PORT");
  expect(planned).toContain("GIT_CONFIG_VALUE_0");
  expect(named).toEqual([]);
});

test("a variable Lando sets is named once the service sets it", async () => {
  const { named } = await variablesChanged({}, { environment: { NODE_EXTRA_CA_CERTS: "/app/ca.pem" } });
  expect(named).toEqual(["environment.NODE_EXTRA_CA_CERTS"]);
});
