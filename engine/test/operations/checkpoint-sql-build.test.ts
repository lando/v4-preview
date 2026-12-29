import { expect, spyOn, test } from "bun:test";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AbsolutePath, appliedPlanRecord } from "@lando/sdk/schema";
import { AppPlanner, BuildOrchestrator, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { serviceWithArtifact } from "../../src/services/build-artifact-runner.ts";
import { layer as builds } from "../../src/services/build-orchestrator.ts";
import { withOperationImages } from "../../src/services/operation-images.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { beta, storeB } from "./checkpoint-plan-fixture.ts";
import { expectRestoreRefusal } from "./checkpoint-runtime-fixture.ts";
import { imageIdOf, unstamped } from "./data-version-support.ts";

test.each([
  ["Dockerfile", "built", true],
  ["copied file", "reused", false],
  ["missing context", "built", false],
  ["legacy record", "built", true],
  ["unchanged", "built", false],
  ["ignored file", "reused", true],
  ["unchanged", "operation", true],
  ["edit after suspension", "reused", true],
] as const)(
  "a PostgreSQL checkpoint checks the build context (%s, %s Dockerfile image)",
  (change, build, noSnapshot) =>
    withApp(async ({ applied, faults, capture, snapshots, provider, provide }) => {
      const database = applied.services[beta];
      if (database === undefined) throw new Error("Missing fixture database.");
      const context = AbsolutePath.make(join(applied.root, "postgres"));
      const dockerfile = (major: number) =>
        writeFile(
          join(context, "Dockerfile"),
          `FROM postgres:${major}\nCOPY init.sql /docker-entrypoint-initdb.d/\n`,
        );
      await mkdir(context);
      await dockerfile(16);
      await writeFile(join(context, "init.sql"), "SELECT 1;\n");
      await writeFile(join(context, ".dockerignore"), "*.log\n");
      const source = { ...database, artifact: { kind: "build", context } as const };
      const plan = makeExecutableAppPlanFixture({ ...applied, services: { [beta]: source } });
      const buildImage = Effect.flatMap(BuildOrchestrator, (builder) => builder.build(plan));
      const run = build === "built" ? buildImage : Effect.andThen(buildImage, buildImage);
      const pull = spyOn(provider, "pullArtifact").mockImplementation(({ ref }) =>
        Effect.succeed({ providerId: applied.provider, ref }),
      );
      const built = await Effect.runPromise(
        provide((build === "operation" ? withOperationImages(run) : run).pipe(Effect.provide(builds))),
      ).finally(() => pull.mockRestore());
      expect(built.artifacts.get(beta)?.outcome).toBe(build === "reused" ? "reused" : "built");
      const output = built.plan.services[beta];
      if (output?.artifact?.kind !== "ref") throw new Error("Missing built database image.");
      const previous =
        change === "legacy record"
          ? serviceWithArtifact(source, { ...output.artifact, providerId: applied.provider })
          : output;
      const current = appliedPlanRecord({ ...applied, services: { ...applied.services, [beta]: previous } });
      const desired = unstamped(
        makeExecutableAppPlanFixture({
          ...applied,
          services: { ...applied.services, [beta]: source },
        }),
      );
      faults.databaseImage = imageIdOf("16");
      const saved = await capture();
      const before = await snapshots();
      const restore = provide(
        restoreAppCheckpoint({ reference: saved.id, noSnapshot }, () =>
          Effect.promise(async () => {
            if (change === "Dockerfile") await dockerfile(17);
            if (change === "copied file") await writeFile(join(context, "init.sql"), "SELECT 2;\n");
            if (change === "ignored file") await writeFile(join(context, "build.log"), "not an input");
            if (change === "missing context") await rename(context, `${context}-moved`);
          }),
        ).pipe(
          Effect.provideService(AppPlanner, {
            plan: () => Effect.succeed(makeExecutableAppPlanFixture(desired)),
          }),
          Effect.updateService(RuntimeProviderRegistry, (registry) => ({
            ...registry,
            resolveAppliedPlan: () => Effect.succeed(current),
          })),
        ),
      );
      if (change === "edit after suspension") {
        // Replacement must use admission's inputs, but the next restore must read the context again.
        const suspend = provider.suspend;
        if (suspend === undefined) throw new Error("Missing fixture suspension.");
        const edit = spyOn(provider, "suspend").mockImplementationOnce((target, identity) =>
          suspend(target, identity).pipe(Effect.tap(() => Effect.promise(() => dockerfile(17)))),
        );
        try {
          expect((await Effect.runPromise(restore)).restored).toContain(storeB);
        } finally {
          edit.mockRestore();
        }
      }
      if (change === "unchanged" || change === "ignored file") {
        expect((await Effect.runPromise(restore)).restored).toContain(storeB);
      } else {
        await expectRestoreRefusal(provider, restore);
        expect(await snapshots()).toEqual(before);
      }
    }, "postgres"),
);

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
