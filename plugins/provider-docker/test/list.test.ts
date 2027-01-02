import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { type DockerApiClient, makeRuntimeProvider, persistAppliedPlan } from "@lando/provider-docker";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const providerId = ProviderId.make("docker");
const web = ServiceName.make("web");
const database = ServiceName.make("database");
const plan = makeAppliedAppPlanFixture({
  id: AppId.make("listed"),
  name: "listed",
  slug: "listed",
  root: AbsolutePath.make("/tmp/lando-docker-listed"),
  provider: providerId,
  services: {
    [web]: makeServicePlanFixture({ name: web, type: "node", provider: providerId }),
    [database]: makeServicePlanFixture({ name: database, type: "postgres", provider: providerId }),
  },
});
const webLabels = { "dev.lando.app": plan.id, "dev.lando.service": web, "dev.lando.app-root": plan.root };
const unplannedLabels = (app: string) => ({
  "dev.lando.app": app,
  "dev.lando.service": "worker",
  "dev.lando.app-root": `/tmp/${app}`,
});

// The planned web container exists, the planned database container does not, and two containers
// no plan accounts for (one of them a scratch run) carry Lando labels.
const api: DockerApiClient = {
  info: Effect.succeed({ ID: "fixture-docker" }),
  request: (input) => {
    if (input.path.startsWith("/containers/json"))
      return Effect.succeed({
        status: 200,
        body: JSON.stringify([
          { Id: "web-id", Names: ["/lando-listed--web"], State: "running", Labels: webLabels },
          {
            Id: "orphan-id",
            Names: ["/lando-orphan--worker"],
            State: "exited",
            Labels: unplannedLabels("orphan"),
          },
          {
            Id: "scratch-id",
            Names: ["/lando-scratch--worker"],
            State: "running",
            Labels: { ...unplannedLabels("scratch"), "dev.lando.scratch": "TRUE" },
          },
        ]),
      });
    if (input.path === "/containers/lando-listed--web/json")
      return Effect.succeed({
        status: 200,
        body: JSON.stringify({ Id: "web-id", State: { Status: "running" }, Config: { Labels: webLabels } }),
      });
    return Effect.succeed({ status: 404, body: '{"message":"No such container"}' });
  },
};

let stateDir = "";
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "docker-list-"));
});
afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

const providerWithAppliedPlan = async () => {
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
    AbsolutePath.make(stateDir),
    ownerOnlyFileAccess,
  );
  await Effect.runPromise(persistAppliedPlan(state, plan));
  return Effect.runPromise(
    makeRuntimeProvider({
      platform: "linux",
      env: {},
      dockerApi: api,
      appliedPlanState: state,
      appliedPlanStateDir: stateDir,
    }),
  );
};

test("Docker list reports a planned service whose container is missing as absent", async () => {
  // Given
  const provider = await providerWithAppliedPlan();
  // When
  const rows = await Effect.runPromise(provider.list({ app: plan.id }));
  // Then
  expect(rows.find((row) => row.service === database)).toMatchObject({
    app: plan.id,
    providerId,
    status: "absent",
    publications: { status: "missing" },
    mounts: { status: "missing" },
  });
  expect(rows.find((row) => row.service === web)).toMatchObject({ status: "running", containerId: "web-id" });
});

test.each([
  [{}, ["listed"]],
  [{ includeUnplanned: true }, ["listed", "orphan"]],
  [{ includeUnplanned: true, includeScratch: true }, ["listed", "orphan", "scratch"]],
] as const)("Docker list with filter %j reports apps %j", async (filter, apps) => {
  // Given
  const provider = await providerWithAppliedPlan();
  // When
  const rows = await Effect.runPromise(provider.list(filter));
  // Then
  expect([...new Set(rows.map((row) => String(row.app)))]).toEqual([...apps]);
});
