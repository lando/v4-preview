import { expect, test } from "bun:test";
import { dirname } from "node:path";
import { makeDiskBackend, makeManagedFileService } from "@lando/managed-file/service";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { SnapshotParticipant } from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import { BuildOrchestrator, ManagedFileService } from "@lando/sdk/services";
import { Context, Effect, Schema } from "effect";
import { createAppWorktree } from "../../src/operations/app-worktree.ts";
import { sqlParticipant, withCheckpointParticipant } from "../../src/operations/checkpoint-stores.ts";
import { PluginContributionGraph } from "../../src/plugins/contribution-graph.ts";
import * as ProcessRunner from "../../src/services/process-runner.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { withApp } from "./checkpoint-fixture.ts";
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

test.each(["checkpoint", "live"] as const)(
  "a %s worktree seed uses its own participant from source inventory through target validation",
  (mode) =>
    withApp(async (app) => {
      const source = app.applied;
      const target = { ...worktree(source), name: `${source.slug}-feature` };
      const options =
        mode === "checkpoint" ? { fromCheckpoint: (await app.capture()).id } : { seedData: true };
      commitLandofile(source.root);
      const { runtime } = seedBuildFixture(app, { source, target });
      const managed = await Effect.runPromise(
        makeDiskBackend({ defaultBase: () => target.root, privateFileAccess: ownerOnlyFileAccess }).pipe(
          Effect.flatMap((backend) => makeManagedFileService(backend)),
        ),
      );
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
