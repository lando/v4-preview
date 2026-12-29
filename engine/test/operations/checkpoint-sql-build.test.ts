import { expect, spyOn, test } from "bun:test";
import { appliedPlanRecord } from "@lando/sdk/schema";
import { AppPlanner, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { serviceWithArtifact } from "../../src/services/build-artifact-runner.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { beta, storeB } from "./checkpoint-plan-fixture.ts";
import { expectRestoreRefusal } from "./checkpoint-runtime-fixture.ts";
import { imageIdOf, unstamped } from "./data-version-support.ts";

test.each([
  ["base", false],
  ["step", true],
  ["config", false],
  ["user", true],
  ["platform", false],
  ["missing provenance", true],
  ["retagged base", true],
  ["retagged output", false],
  ["missing output", true],
  ["reordered config", false],
  ["app step", true],
] as const)("a PostgreSQL checkpoint checks the image build, not just the base (%s)", (change, noSnapshot) =>
  withApp(async ({ applied, faults, capture, snapshots, provider, provide }) => {
    const database = applied.services[beta];
    if (database?.artifact?.kind !== "ref") throw new Error("Missing fixture server image.");
    faults.databaseImage = imageIdOf("16");
    const saved = await capture();
    const before = await snapshots();
    const extensions = (edit?: typeof change) => {
      const server = { key: "server", digest: edit === "config" ? "new" : "old" };
      const dir = { key: "dir", digest: "same" };
      return {
        ...(edit === "platform" && { compose: { platform: "linux/arm64" } }),
        "@lando/core/service-features": {
          buildSteps: [
            { phase: "build", command: edit === "step" ? "touch /new" : "touch /old" },
            { phase: "app", command: edit === "app step" ? "echo new" : "echo old" },
          ],
          configSources: edit === "reordered config" ? [server, dir] : [dir, server],
        },
      };
    };
    const built = serviceWithArtifact(
      { ...database, extensions: extensions() },
      { providerId: applied.provider, ref: "lando-build-postgres", origin: "build" },
    );
    const previous = change === "missing provenance" ? { ...built, extensions: extensions() } : built;
    const current = appliedPlanRecord({ ...applied, services: { ...applied.services, [beta]: previous } });
    const desired = unstamped(
      makeExecutableAppPlanFixture({
        ...applied,
        services: {
          ...applied.services,
          [beta]: {
            ...database,
            ...(change === "base" && { artifact: { ...database.artifact, ref: "another-postgres:16" } }),
            ...(change === "user" && { user: "postgres" }),
            extensions: extensions(change),
          },
        },
      }),
    );
    const lookup = spyOn(provider, "findArtifact").mockImplementation(({ ref }) => {
      const output = ref === "lando-build-postgres";
      if (output && change === "missing output") return Effect.succeed(undefined);
      const replaced = change === (output ? "retagged output" : "retagged base");
      return Effect.succeed({
        ref,
        providerId: applied.provider,
        imageId: replaced ? "other" : output ? faults.databaseImage : "base",
        env: { PG_MAJOR: !output && replaced ? "17" : "16" },
      });
    });
    const restore = provide(
      restoreAppCheckpoint({ reference: saved.id, noSnapshot }).pipe(
        Effect.provideService(AppPlanner, {
          plan: () => Effect.succeed(makeExecutableAppPlanFixture(desired)),
        }),
        Effect.updateService(RuntimeProviderRegistry, (registry) => ({
          ...registry,
          resolveAppliedPlan: () => Effect.succeed(current),
        })),
      ),
    );
    try {
      if (change === "app step" || change === "reordered config") {
        expect((await Effect.runPromise(restore)).restored).toContain(storeB);
      } else {
        await expectRestoreRefusal(provider, restore);
        expect(await snapshots()).toEqual(before);
      }
    } finally {
      lookup.mockRestore();
    }
  }, "postgres"),
);
