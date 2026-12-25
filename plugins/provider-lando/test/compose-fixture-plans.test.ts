import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { providerLandoCapabilitiesForPlatform } from "@lando/provider-lando";
import { CapabilityError } from "@lando/sdk/errors";
import { Effect } from "effect";
import {
  type ComposeFixture,
  composeFixtureIds,
  composeFixtures,
  planComposeFixture,
} from "./compose-fixture-plans.ts";

const plan = (fixture: ComposeFixture) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => realpath(await mkdtemp(join(tmpdir(), "lando-compose-plan-")))),
    (appRoot) =>
      planComposeFixture({
        fixture,
        appRoot,
        name: "compose-fixture",
        publishedPort: 18_443,
        capabilities: providerLandoCapabilitiesForPlatform("linux"),
        paths: makeLandoPaths(),
      }),
    (appRoot) => Effect.promise(() => rm(appRoot, { recursive: true, force: true })),
  );

test.each([...composeFixtureIds])("plans the %s fixture the live suite starts", async (id) => {
  const { services } = await Effect.runPromise(plan(composeFixtures[id]));
  expect(Object.keys(services)).toContain(composeFixtures[id].service);
});

test.each([
  { file: "upstream/simple_secretfile.compose.yaml", service: "entry", key: "secrets" },
  { file: "corpus/service-profiles.compose.yaml", service: "debugger", key: "profiles" },
])("refuses $key in $file while planning", async ({ file, service, key }) => {
  const error = await Effect.runPromise(Effect.flip(plan({ file, service })));
  expect(error).toBeInstanceOf(CapabilityError);
  expect(error).toMatchObject({
    service,
    key,
    capability: "composeSpec",
    providerId: "lando",
    remediation: expect.any(String),
  });
});
