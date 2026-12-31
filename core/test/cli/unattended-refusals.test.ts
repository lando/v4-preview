import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestDataset, TestRemoteSource } from "@lando/core/testing";
import { makeTestDataMover } from "@lando/data-mover/testing";
import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { globalStart } from "@lando/engine/operations/global-start";
import { startApp } from "@lando/engine/operations/start";
import { makePluginTrustStore } from "@lando/engine/plugins/trust-store";
import { WorkspaceListResultSchema } from "@lando/engine/workspaces/local";
import type { CommandConfirmationError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId } from "@lando/sdk/schema";
import {
  AppPlanner,
  ConfigService,
  DataMover,
  Dataset,
  InteractionService,
  PluginTrustStore,
  ProcessRunner,
  RemoteSource,
  RuntimeCwd,
  RuntimeProvider,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Exit, Layer, Schema, Scope } from "effect";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input.ts";
import { appConfigMigrateOptionsFromInput } from "../../src/cli/command-specs/app-config.ts";
import { confirmationFacts } from "../../src/cli/destructive-policy.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";
import { builtInSpec, loadedBuiltIns } from "../_support/built-in-specs.ts";
import { runFixtureGit } from "../_support/git-repository.ts";
import * as TestLandofile from "../_support/landofile-layer.ts";
import { appConfigMigrateWithOwnerOnlyFileAccess } from "../_support/private-file-access.ts";
import { processRunnerFor } from "../_support/process-runner.ts";
import { atApp, storageTestApp, withUnusedDbVolumes } from "../_support/storage-reset-cli.ts";
import { currentTestPlan } from "../_support/value-contracts.ts";
import { makeMigrationFixture, managedLandofile } from "./fixtures/recipe-migrations.ts";
import {
  checkpointId,
  checkpointLabel,
  linkedPath,
  prepareRecoveryRefusals,
  standaloneId,
} from "./fixtures/recovery-refusals.ts";
import { makePoweroffFixture } from "./poweroff-support.ts";

type Runnable = Effect.Effect<unknown, unknown>;

/** A command with something to ask about, and a reading of everything it could have changed. */
interface Prepared {
  readonly run: (input: unknown) => Runnable;
  readonly state: () => Promise<unknown>;
}

const scope = Effect.runSync(Scope.make());
let app: Effect.Success<typeof storageTestApp>;
let directory: string;
let recovery: Awaited<ReturnType<typeof prepareRecoveryRefusals>>;

beforeAll(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "lando-unattended-")));
  app = await Effect.runPromise(storageTestApp.pipe(Scope.provide(scope)));
  await Effect.runPromise(Effect.scoped(withUnusedDbVolumes(app)) as Runnable);
  await Effect.runPromise(Effect.scoped(atApp(app, globalStart())) as Runnable);
  await leaveMissingApp();
  recovery = await prepareRecoveryRefusals(app, directory);
}, 60_000);
afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await rm(directory, { recursive: true, force: true });
});

/** Starts a second app under the same data root and deletes its folder, so `apps:gc` finds its leftovers. */
const leaveMissingApp = async () => {
  const root = await realpath(await mkdtemp(join(directory, "gone-")));
  await Bun.write(
    join(root, ".lando.yml"),
    "name: gone\nservices:\n  web:\n    type: compose\n    image: alpine\n",
  );
  await Effect.runPromise(Effect.scoped(atApp({ ...app, root }, startApp())) as Runnable);
  await rm(root, { recursive: true, force: true });
};

const specRun = (id: string, input: unknown) => builtInSpec(id).run(input) as Runnable;

/** Runs in an app with unused volumes, beside a started global app, on a recording provider. */
const inApp = (id: string): Prepared => ({
  run: (input) => atApp(app, specRun(id, input)) as Runnable,
  state: () =>
    Effect.runPromise(
      atApp(
        app,
        Effect.flatMap(
          RuntimeProviderRegistry,
          (registry) => registry.observeRuntime ?? Effect.die("the scenario provider reports its runtime"),
        ),
      ) as Runnable,
    ),
});

const checkpoint = (id: string): Prepared => {
  const prepared = inApp(id);
  return { ...prepared, state: async () => [await recovery.checkpointState(), await prepared.state()] };
};

const poweroff = async (): Promise<Prepared> => {
  const fixture = await makePoweroffFixture({
    dataRoot: directory,
    scratch: [
      {
        id: "try",
        app: { kind: "scratch", id: AppId.make("try"), root: AbsolutePath.make("/scratch/try") },
        source: { kind: "fork" },
        mode: "full",
        created: "2026-08-01T00:00:00.000Z",
        status: "detached",
      },
    ],
  });
  return {
    run: (input) => specRun("apps:poweroff", input).pipe(Effect.provide(fixture.layer)),
    state: async () => [...fixture.calls],
  };
};

const pluginRemove = async (): Promise<Prepared> => {
  const name = "@acme/plugin-demo";
  const path = join(directory, "plugins", name, "1.0.0");
  const registry = join(directory, "plugins", "registry.json");
  await mkdir(path, { recursive: true });
  await Bun.write(join(path, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
  await Bun.write(registry, JSON.stringify({ [name]: { name, version: "1.0.0", path } }));
  const services = Layer.mergeAll(
    Layer.succeed(PluginTrustStore, makePluginTrustStore(join(directory, "plugin-trust.yml"))),
    Layer.succeed(
      ProcessRunner,
      processRunnerFor(() => Effect.succeed({ exitCode: 0 })),
    ),
    Layer.succeed(
      ConfigService,
      ConfigService.of({
        get: (key: string) => Effect.succeed(key === "userDataRoot" ? directory : undefined),
        getEffective: () => Effect.succeed({}),
      } as never),
    ),
  );
  return {
    run: (input) => specRun("meta:plugin:remove", input).pipe(Effect.provide(services)),
    state: async () => [await Bun.file(registry).text(), await Bun.file(join(path, "package.json")).exists()],
  };
};

const snapshotsGc = (): Prepared => {
  const removed: string[] = [];
  const services = Layer.mergeAll(
    Layer.succeed(DataMover, {
      ...makeTestDataMover().service,
      findOrphanedSnapshots: Effect.map(RuntimeProvider, ({ id: provider }) => [
        {
          ref: { provider, id: "a", digest: "sha256:a", sizeBytes: 1024, format: "native" as const },
          createdAt: DateTime.makeUnsafe(0),
          labels: {},
        },
      ]) as never,
      removeOrphanedSnapshot: ({ ref }) => Effect.sync(() => void removed.push(ref.id)),
    }),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () =>
          Effect.succeed({
            ...TestRuntimeProvider,
            id: "lando",
            capabilities: { ...TestRuntimeProvider.capabilities, volumeSnapshot: "native" as const },
            getStatus: Effect.succeed({ state: "running" as const }),
          }),
      }),
    ),
  );
  return {
    run: (input) => specRun("meta:snapshots:gc", input).pipe(Effect.provide(services)),
    state: async () => [...removed],
  };
};

const remote = async (id: "app:pull" | "app:push"): Promise<Prepared> => {
  const root = await realpath(await mkdtemp(join(directory, "remote-")));
  await Bun.write(
    join(root, ".lando.yml"),
    `name: remote-app\nremotes:\n  test: ${JSON.stringify(TestRemoteSource.config)}\nservices:\n  web:\n    type: node\n`,
  );
  const plan = currentTestPlan(TestDataset.context.plan);
  const services = Layer.mergeAll(
    Layer.succeed(RemoteSource, RemoteSource.of(TestRemoteSource.source)),
    Layer.succeed(Dataset, Dataset.of(TestDataset.dataset)),
    TestLandofile.layer,
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(plan) })),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({ select: () => Effect.die("nothing may reach the provider") }),
    ),
  );
  return {
    run: (input) =>
      specRun(id, input).pipe(
        Effect.updateService(CliInvocation, (invocation) => ({ ...invocation, cwd: root })),
        Effect.provide(services),
      ),
    state: () =>
      Effect.runPromise(
        Effect.all([
          TestRemoteSource.observations.datasetDelegations(),
          TestDataset.observations.dataMoverTransfers(),
        ]),
      ),
  };
};

const configMigrate = async (): Promise<Prepared> => {
  const root = await realpath(await mkdtemp(join(directory, "migrate-")));
  const file = join(root, ".lando.yml");
  await Bun.write(file, managedLandofile());
  const { target, migrations } = makeMigrationFixture();
  const recipes = new Map([[target.identity.recipeId, { snapshot: target, migrations }]]);
  return {
    // No bundled recipe has a migration yet, so the fixture's recipes go in beside the spec's options.
    run: (input) =>
      Effect.flatMap(appConfigMigrateOptionsFromInput(input), (options) =>
        appConfigMigrateWithOwnerOnlyFileAccess({ ...options, cwd: root, recipes }),
      ) as Runnable,
    state: () => Bun.file(file).text(),
  };
};

const workspaceRemove = async (): Promise<Prepared> => {
  const root = await realpath(await mkdtemp(join(directory, "workspace-")));
  await runFixtureGit(root, ["init", "--quiet", "--initial-branch=main"]);
  await Bun.write(
    join(root, ".lando.yml"),
    // The applied plan has to name the provider that reports the app, as it does for real.
    "name: shop\nprovider: test\nrouter:\n  enabled: false\nservices:\n  web:\n    type: compose\n    image: alpine\n",
  );
  await runFixtureGit(root, ["add", ".lando.yml"]);
  await runFixtureGit(root, ["commit", "--quiet", "--no-gpg-sign", "-m", "Add app"]);
  const project = { ...app, root, host: { ...app.host, cwd: root } };
  const inProject = (id: string, input: unknown) =>
    atApp(project, specRun(id, input).pipe(Effect.provideService(RuntimeCwd, root))) as Runnable;
  const command = (id: string, argv: readonly string[]) =>
    inProject(id, compiledCommandInputFromArgv(id, argv));
  await Effect.runPromise(command("apps:workspace:create", ["spike", "--cpus=0.125", "--memory=256MiB"]));
  return {
    run: (input) => inProject("apps:workspace:remove", input),
    // Looking at a workspace records when that was, and the commit it saw.
    state: async () =>
      Schema.decodeUnknownSync(WorkspaceListResultSchema)(
        await Effect.runPromise(command("apps:workspace:list", [])),
      ).workspaces.map(({ observedAt: _at, headCommit: _head, ...workspace }) => workspace),
  };
};

const commands: Readonly<
  Record<
    string,
    {
      readonly argv?: ReadonlyArray<string>;
      /** What the refusal says the command would do; `inApp` paths and volume names vary. */
      readonly steps: ReadonlyArray<string | RegExp>;
      readonly prepare: () => Prepared | Promise<Prepared>;
    }
  >
> = {
  "app:checkpoint:prune": {
    argv: ["--keep-latest", "0"],
    steps: [/\b1 manual checkpoint\b.*\bunshared snapshots\b/u, checkpointId],
    prepare: () => checkpoint("app:checkpoint:prune"),
  },
  "app:checkpoint:remove": {
    argv: [checkpointLabel],
    steps: [/^Remove checkpoint [\da-f-]+ and its unshared snapshots\?$/u],
    prepare: () => checkpoint("app:checkpoint:remove"),
  },
  "app:checkpoint:restore": {
    argv: [checkpointLabel, "--no-snapshot"],
    steps: [
      /--no-snapshot/u,
      /[\da-f-]{36}.*confirmation-fixture/u,
      /lando-storage-fixture--files--\S+.*\bfiles\b/u,
    ],
    prepare: () => checkpoint("app:checkpoint:restore"),
  },
  "app:config:migrate": { steps: [/^Apply [\w-]+ at /u], prepare: configMigrate },
  "app:destroy": {
    argv: ["--purge", "--purge-caches"],
    steps: [
      "Delete containers, networks and routes, including container writable layers and unused anonymous volumes.",
      "Delete app and service data volumes (including databases).",
      "Delete saved snapshots, checkpoints and leftover snapshot files, including SQLite recovery files.",
      "Delete unused shared cache volumes and this app's unused built images.",
    ],
    prepare: () => inApp("app:destroy"),
  },
  "app:pull": {
    argv: [`test@${TestRemoteSource.supportedEnv}`, "--only", "database"],
    steps: [/./u],
    prepare: () => remote("app:pull"),
  },
  "app:push": {
    argv: [`test@${TestRemoteSource.supportedEnv}`, "--only", "database"],
    steps: [/./u],
    prepare: () => remote("app:push"),
  },
  "app:rebuild": {
    steps: ["Delete and recreate the containers of this app. Files kept only inside them are lost."],
    prepare: () => inApp("app:rebuild"),
  },
  "app:storage:prune": {
    steps: [
      /^Delete volume lando-storage-fixture--db--home--[\w-]+\.$/u,
      "Delete volume lando-storage-fixture--db--mysql-data.",
    ],
    prepare: () => inApp("app:storage:prune"),
  },
  "app:storage:reset": {
    argv: ["--service", "files"],
    steps: [
      "Remove the containers of files that use the volumes.",
      /^Delete volume lando-storage-fixture--files--\S+\.$/u,
      /^Delete volume lando-storage-fixture--files--\S+\.$/u,
      /^Delete volume lando-storage-fixture--files--\S+\.$/u,
      "Start files on fresh storage.",
    ],
    prepare: () => inApp("app:storage:reset"),
  },
  "app:worktree:destroy": {
    argv: [linkedPath, "--remove-git-worktree", "--force", "--purge"],
    steps: [
      /containers.*networks.*routes/u,
      /data volumes.*databases/u,
      /snapshots.*checkpoints/u,
      /Git checkout.*unmerged.*uncommitted.*ignored/u,
    ],
    prepare: () => ({
      run: (input) => atApp(recovery.worktree, specRun("app:worktree:destroy", input)),
      state: recovery.worktreeState,
    }),
  },
  "apps:gc": {
    argv: ["--prune"],
    steps: [
      "Remove records of finished accelerated starts.",
      /^Delete the containers, shell history, app caches, worker logs, and unfinished config update left by \S+\.$/u,
    ],
    prepare: () => inApp("apps:gc"),
  },
  "apps:poweroff": {
    steps: ["Stop running Lando apps.", "Delete scratch app try and its data."],
    prepare: poweroff,
  },
  "apps:workspace:remove": {
    argv: ["spike"],
    steps: [
      "Stop workspace spike.",
      "Bring the commits of workspace spike into this project.",
      "Delete the folder of workspace spike.",
    ],
    prepare: workspaceRemove,
  },
  "meta:global:destroy": {
    argv: ["--purge"],
    steps: [
      "Delete the global Lando app's containers.",
      "Delete the global Lando app's networks.",
      "Delete the global Lando app's data volumes.",
      "Delete the global Lando app's built images.",
    ],
    prepare: () => inApp("meta:global:destroy"),
  },
  "meta:global:rebuild": {
    steps: [/^Delete and recreate the \S+ container\.$/u],
    prepare: () => inApp("meta:global:rebuild"),
  },
  "meta:plugin:remove": { argv: ["@acme/plugin-demo"], steps: [/./u], prepare: pluginRemove },
  "meta:snapshots:forget": {
    argv: [standaloneId, "--store", "files"],
    steps: [/./u],
    prepare: async () => {
      await recovery.prepareStandalone();
      return checkpoint("meta:snapshots:forget");
    },
  },
  "meta:snapshots:gc": { argv: ["--prune"], steps: [/./u], prepare: snapshotsGc },
};

/** Runs the command where a person is ready to answer `yes` or `no` at a terminal. */
const invoke = async (
  id: string,
  options: { readonly argv?: ReadonlyArray<string>; readonly ci?: boolean; readonly answer: boolean },
) => {
  const command = commands[id];
  if (command === undefined) throw new Error(`No fixture for ${id}`);
  const prepared = await command.prepare();
  const before = await prepared.state();
  const asked: string[] = [];
  const interaction = InteractionService.of({
    ...makeTestInteractionService().service,
    isInteractive: Effect.succeed(true),
    confirm: ({ message }) =>
      Effect.sync(() => {
        asked.push(message);
        return options.answer;
      }),
  });
  const input = compiledCommandInputFromArgv(id, [...(command.argv ?? []), ...(options.argv ?? [])]);
  const env = options.ci === true ? { CI: "true" } : { CI: "" };
  const result = await Effect.runPromise(
    prepared.run(input).pipe(
      Effect.provideService(ConfirmationPrompt, {
        canPresent: true,
        confirm: ({ message }) =>
          Effect.sync(() => {
            asked.push(message);
            return options.answer ? ("accepted" as const) : ("declined" as const);
          }),
      }),
      Effect.provideService(InteractionService, interaction),
      Effect.updateService(CliInvocation, (invocation) => ({
        ...invocation,
        env: { ...invocation.env, ...env },
      })),
      Effect.scoped,
      Effect.result,
    ),
  );
  return { result, asked, before, after: await prepared.state() };
};

test("every built-in that asks on the CLI has a fixture here", () => {
  const asking = loadedBuiltIns.flatMap(({ spec }) =>
    spec.destructive !== undefined &&
    ["always", "when-needed"].includes(confirmationFacts(spec.destructive).asks)
      ? [spec.id]
      : [],
  );
  expect(Object.keys(commands).sort()).toEqual([...asking].sort());
});

test.each(Object.keys(commands).filter((id) => id !== "app:config:migrate"))(
  "%s asks a person at a terminal",
  async (id) => {
    const { result, asked, before, after } = await invoke(id, { answer: false });
    expect(asked).toHaveLength(1);
    expect(result).toMatchObject({ failure: { reason: "declined", commandId: id } });
    expect(after).toEqual(before);
  },
  30_000,
);

test.each(
  Object.keys(commands).flatMap((id) => [
    { id, run: "--format=json", options: { argv: ["--format=json"] } },
    { id, run: "CI", options: { ci: true } },
  ]),
)(
  "$id refuses under $run and starts nothing, even with a person ready to approve",
  async ({ id, options }) => {
    const { result, asked, before, after } = await invoke(id, { ...options, answer: true });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandConfirmationError", reason: "non-interactive", commandId: id, flag: "yes" },
    });
    const refused = result as unknown as { readonly failure: CommandConfirmationError };
    const steps = refused.failure.steps ?? [];
    const expected = commands[id]?.steps ?? [];
    // A pattern alone stands for a list whose length the fixture decides.
    if (expected.length === 1 && expected[0] instanceof RegExp) expect(steps).not.toBeEmpty();
    else expect(steps).toHaveLength(expected.length);
    for (const [index, step] of steps.entries()) {
      const wanted = expected.length === 1 ? expected[0] : expected[index];
      if (wanted instanceof RegExp) expect(step).toMatch(wanted);
      else expect(step).toBe(wanted ?? "");
    }
    expect(asked).toEqual([]);
    expect(after).toEqual(before);
  },
  30_000,
);

test("app:rebuild with named services lists each one and the services they depend on", async () => {
  const { result, before, after } = await invoke("app:rebuild", {
    argv: ["--service", "db", "--service", "files"],
    ci: true,
    answer: true,
  });
  expect(result).toMatchObject({
    failure: {
      steps: [
        "Delete and recreate the db container. Files kept only inside it are lost.",
        "Delete and recreate the files container. Files kept only inside it are lost.",
        "Delete and recreate the containers of the services they depend on. Files kept only inside them are lost.",
      ],
    },
  });
  expect(after).toEqual(before);
});

test.each(["--dry-run", "--yes"])(
  "meta:snapshots:forget %s targets only the selected record",
  async (flag) => {
    const { result, asked, before, after } = await invoke("meta:snapshots:forget", {
      argv: [flag, "--format=json"],
      answer: false,
    });
    const { owner, store, digest } = recovery.standalone;
    expect(asked).toEqual([]);
    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        id: standaloneId,
        store: store.store,
        ownerKey: owner.ownerKey,
        digest,
        forgotten: flag === "--yes",
        imageStatus: "unknown",
      },
    });
    if (flag === "--dry-run") expect(after).toEqual(before);
    else {
      const remaining = await recovery.checkpointState();
      expect(remaining.snapshots.some((entry) => entry.id === standaloneId)).toBe(false);
      expect(remaining.checkpoints.checkpoints.map(({ id }) => id)).toEqual([checkpointId]);
      expect(remaining.snapshots.map(({ checkpointRefs }) => checkpointRefs)).toEqual([[checkpointId]]);
    }
  },
  30_000,
);
