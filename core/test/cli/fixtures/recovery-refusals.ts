import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { publishCheckpoint } from "@lando/data-mover/checkpoints";
import { openSnapshot } from "@lando/data-mover/snapshot-catalog";
import { listAppCheckpoints } from "@lando/engine/operations/app-checkpoint";
import { startApp } from "@lando/engine/operations/start";
import { AbsolutePath, ServiceName, planAppIdentity, planDataId, snapshotHandle } from "@lando/sdk/schema";
import {
  DataMover,
  PathsService,
  RuntimeProvider,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { runFixtureGit } from "../../_support/git-repository.ts";
import { atApp, type storageTestApp } from "../../_support/storage-reset-cli.ts";

export const checkpointId = "ed645274-0ca8-44cb-b49d-453acdefcb71";
export const checkpointLabel = "confirmation-fixture";
export const standaloneId = "standalone-native";
export const linkedPath = "../linked";

export const prepareRecoveryRefusals = async (
  source: Effect.Success<typeof storageTestApp>,
  directory: string,
) => {
  const checkpoint = await Effect.runPromise(
    Effect.scoped(
      atApp(
        source,
        Effect.gen(function* () {
          const registry = yield* RuntimeProviderRegistry;
          const plan = yield* registry.resolveAppliedPlan(AbsolutePath.make(source.root), undefined, "exact");
          const service = ServiceName.make("files");
          const mount = plan?.services[service]?.mounts.find((candidate) => candidate.type === "volume");
          if (plan === undefined || mount === undefined) return yield* Effect.die("Missing fixture volume");
          const owner = planAppIdentity(plan);
          const dataName = planDataId(plan);
          const reference = { app: dataName, store: mount.store };
          const provider = yield* registry.select(plan);
          const mover = yield* DataMover;
          // The modeled provider writes no live data; set up a real catalog pin without testing capture here.
          const handle = yield* mover
            .snapshot(reference)
            .pipe(Effect.provideService(RuntimeProvider, provider));
          const fixture = {
            id: checkpointId,
            owner,
            dataName,
            recoveryReason: "manual",
            label: checkpointLabel,
            createdAt: yield* DateTime.now,
            members: [{ service, store: mount.store, handle }],
          } as const;
          yield* publishCheckpoint(fixture);
          return fixture;
        }),
      ),
    ),
  );
  const checkpointState = () =>
    Effect.runPromise(
      Effect.scoped(
        atApp(
          source,
          Effect.all({
            checkpoints: listAppCheckpoints(),
            snapshots: DataMover.use((mover) => mover.listSnapshots({ ownerKey: checkpoint.owner.ownerKey })),
          }),
        ),
      ),
    );

  const image = { id: standaloneId, digest: "sha256:standalone", sizeBytes: 1024 };
  const standalone = {
    owner: checkpoint.owner,
    ...image,
    store: { app: checkpoint.dataName, store: "files" },
    createdAt: checkpoint.createdAt,
    native: { ...image, provider: "lando", format: "native" },
  } as const;
  const prepareStandalone = () =>
    Effect.runPromise(
      Effect.scoped(
        atApp(
          source,
          Effect.gen(function* () {
            const access = { paths: yield* PathsService, stateStore: yield* StateStore };
            const bucket = yield* openSnapshot(access, snapshotHandle(standalone));
            yield* bucket.set(standalone);
          }),
        ),
      ),
    );

  const landofile = "name: linked-refusal\nservices:\n  web:\n    type: compose\n    image: alpine\n";
  return {
    checkpointState,
    standalone,
    prepareStandalone,
    ...(await prepareLinkedWorktree(source, directory, landofile)),
  };
};

export const prepareLinkedWorktree = async (
  source: Effect.Success<typeof storageTestApp>,
  directory: string,
  landofile: string,
) => {
  const root = join(directory, "main");
  const linked = join(directory, "linked");
  await mkdir(root);
  await runFixtureGit(root, ["init", "--quiet", "--initial-branch=main"]);
  await Bun.write(join(root, ".lando.yml"), landofile);
  await runFixtureGit(root, ["add", ".lando.yml"]);
  await runFixtureGit(root, ["commit", "--quiet", "--no-gpg-sign", "-m", "Add app"]);
  await runFixtureGit(root, ["worktree", "add", "--quiet", "-b", "feature", linked]);
  const worktree = { ...source, root, host: { ...source.host, cwd: root } };
  const linkedApp = { ...source, root: linked, host: { ...source.host, cwd: linked } };
  await Effect.runPromise(Effect.scoped(atApp(linkedApp, startApp())));
  await Bun.write(join(linked, "uncommitted.txt"), "keep this work");
  const worktreeState = async () => ({
    git: await runFixtureGit(root, ["worktree", "list", "--porcelain"]),
    file: await Bun.file(join(linked, "uncommitted.txt")).text(),
    runtime: await Effect.runPromise(
      atApp(
        worktree,
        RuntimeProviderRegistry.use(
          (registry) => registry.observeRuntime ?? Effect.die("Missing fixture runtime"),
        ),
      ),
    ),
  });

  return { linked, worktree, worktreeState };
};
