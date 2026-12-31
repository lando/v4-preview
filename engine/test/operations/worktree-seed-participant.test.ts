import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { makeDiskBackend, makeManagedFileService } from "@lando/managed-file/service";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { SnapshotParticipant } from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import { BuildOrchestrator, ManagedFileService } from "@lando/sdk/services";
import { Context, Effect, Schema } from "effect";
import { createAppWorktree } from "../../src/operations/app-worktree.ts";
import { sqlParticipant, withCheckpointParticipant } from "../../src/operations/checkpoint-stores.ts";
import { readProvision } from "../../src/operations/worktree-provision.ts";
import { PluginContributionGraph } from "../../src/plugins/contribution-graph.ts";
import * as ProcessRunner from "../../src/services/process-runner.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { beta } from "./checkpoint-plan-fixture.ts";
import { seedBuildFixture, worktree } from "./checkpoint-seed-fixture.ts";

const commitLandofile = (cwd: string) => {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: { ...process.env, HOME: dirname(cwd), GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git("init", "--quiet", "-b", "main");
  git("add", ".lando.yml");
  git("-c", "user.name=Test", "-c", "user.email=a@b", "commit", "-qm", "Initial");
};

const prepareSeed = async (app: Parameters<typeof seedBuildFixture>[0]) => {
  const source = app.applied;
  const target = { ...worktree(source), name: `${source.slug}-feature` };
  commitLandofile(source.root);
  const { runtime } = seedBuildFixture(app, { source, target });
  const managed = await Effect.runPromise(
    makeDiskBackend({ defaultBase: () => target.root, privateFileAccess: ownerOnlyFileAccess }).pipe(
      Effect.flatMap((backend) => makeManagedFileService(backend)),
    ),
  );
  return { runtime, managed, source, target };
};

test.each(["checkpoint", "live"] as const)(
  "a %s worktree seed uses its own participant from source inventory through target validation",
  (mode) =>
    withApp(async (app) => {
      const options =
        mode === "checkpoint" ? { fromCheckpoint: (await app.capture()).id } : { seedData: true };
      const { runtime, managed, source, target } = await prepareSeed(app);
      const participant = await Effect.runPromise(sqlParticipant());
      let loads = 0;
      const validated: string[] = [];
      const load = async (): Promise<SnapshotParticipant> => {
        loads++;
        const seen = new Set<string>();
        const validate = ({ service }: { readonly service: string }) => {
          validated.push(...seen);
          return Effect.fail(
            new SqlRecoveryUnavailableError({
              service,
              reason: "fixture-validation",
              message: "Stop before copying data.",
              remediation: "No fixture copy is needed.",
            }),
          );
        };
        return {
          ...participant,
          stores: (plan) => {
            seen.add(plan.root);
            return participant.stores(plan);
          },
          validate,
          validateSeedSource: validate,
        };
      };
      const manifest = Schema.decodeSync(PluginManifest)({
        name: "@example/alternative",
        version: "1.0.0",
        api: 4,
        contributes: { snapshotParticipants: [{ id: "alternative" }] },
      });
      const entry = {
        name: manifest.name,
        manifest,
        snapshotParticipants: new Map([["alternative", load]]),
      };
      const create = createAppWorktree({ name: "feature", path: target.root, ...options }).pipe(
        Effect.provideService(PluginContributionGraph, {
          plugins: [{ source: "app", manifest, entry }],
          globalPlugins: [],
          commands: [],
          certificateAuthorities: [],
          hostContext: Context.empty(),
        }),
        Effect.provideService(ManagedFileService, managed),
        Effect.provideService(BuildOrchestrator, {
          build: (plan) => Effect.succeed({ plan, artifacts: new Map() }),
          buildApp: () => Effect.die("Unexpected app build."),
        }),
        Effect.provide(ProcessRunner.layer),
        Effect.provide(runtime),
      );
      const operation =
        mode === "live" ? withCheckpointParticipant(sqlParticipant().pipe(Effect.andThen(create))) : create;
      const failure = await Effect.runPromise(app.provide(Effect.flip(operation)));
      expect(failure).toMatchObject({ cause: { reason: "fixture-validation" } });
      expect(loads).toBe(1);
      expect(validated).toEqual([source.root, target.root]);
    }, "postgres"),
);

test.each(["before build", "during build"] as const)(
  "a live worktree seed refuses a source database stopped %s and leaves provisioning staged",
  (whenStopped) =>
    withApp(async (app) => {
      const { runtime, managed, target } = await prepareSeed(app);
      let builds = 0;
      if (whenStopped === "before build") await app.stop(beta);
      const create = createAppWorktree({ name: "feature", path: target.root, seedData: true }).pipe(
        Effect.provideService(ManagedFileService, managed),
        Effect.provideService(BuildOrchestrator, {
          build: (plan) =>
            Effect.gen(function* () {
              builds++;
              if (whenStopped === "during build") yield* Effect.promise(() => app.stop(beta));
              return { plan, artifacts: new Map() };
            }),
          buildApp: () => Effect.die("Unexpected app build."),
        }),
        Effect.provide(ProcessRunner.layer),
        Effect.provide(runtime),
      );
      const failure = await Effect.runPromise(app.provide(Effect.flip(create)));
      expect(failure).toMatchObject({
        _tag: "AppWorktreeError",
        reason: "source-database-not-running",
        message: expect.stringContaining("beta"),
        remediation: expect.stringContaining("lando start"),
      });
      expect(builds).toBe(whenStopped === "before build" ? 0 : 1);
      expect(app.exports).toEqual([]);
      expect((await stat(target.root)).isDirectory()).toBe(true);
      expect(await Effect.runPromise(app.provide(readProvision(target.root)))).toMatchObject({
        phase: "staged",
      });
    }, "postgres"),
);
