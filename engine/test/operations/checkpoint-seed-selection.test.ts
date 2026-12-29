import { expect, test } from "bun:test";
import { ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { selectSeedProfiles } from "../../src/operations/checkpoint-seed-selection.ts";

const services = {
  web: makeServicePlanFixture({ name: ServiceName.make("web") }),
  agent: makeServicePlanFixture({
    name: ServiceName.make("agent"),
    extensions: { compose: { profiles: ["agent"] } },
  }),
  tracing: makeServicePlanFixture({
    name: ServiceName.make("tracing"),
    extensions: { compose: { profiles: ["trace"] } },
  }),
};
const app = makeAppPlanFixture({ services });

test("worktree profiles activate the requested services alongside always-on services", async () => {
  const selected = await Effect.runPromise(selectSeedProfiles(app, ["trace"]));
  expect(Object.keys(selected.services).sort()).toEqual(["tracing", "web"]);
});

test.each([
  { requested: ["TRACE"], services: app.services, reason: "invalid-profile" },
  { requested: ["unknown"], services: app.services, reason: "unknown-profile" },
  { requested: [], services: { agent: services.agent }, reason: "no-active-services" },
])("worktree selection refuses $reason", async ({ requested, services, reason }) => {
  const error = await Effect.runPromise(
    Effect.flip(selectSeedProfiles(makeAppPlanFixture({ ...app, services }), requested)),
  );
  expect(error.reason).toBe(reason);
});
