import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { exists, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { destroyAppWorktree, listAppWorktrees } from "@lando/engine/operations/app-worktree";
import { advanceProvision } from "@lando/engine/testing/state-store";
import { composeFileContent } from "@lando/managed-file/marker";
import { AbsolutePath } from "@lando/sdk/schema";
import { type ConfirmSpec, EventService, HostEnvironment, InteractionService } from "@lando/sdk/services";
import { acquireAdvisoryLockAt } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Deferred, Effect, Fiber } from "effect";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input.ts";
import { worktreeDestroySpec } from "../../src/cli/command-specs/app-worktree.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";
import { atApp, storageTestApp } from "../_support/storage-reset-cli.ts";
import { prepareLinkedWorktree } from "./fixtures/recovery-refusals.ts";

const writeWorktreeLocal = async (root: string, name: string) => {
  const content = composeFileContent(
    "landofile",
    "isolation",
    `name: ${name}\nx-lando-worktree:\n  slug: feature\n  hostnames: []\n  ports: []\n`,
    { owner: "lando-worktree", includeDigest: true },
  );
  await Bun.write(join(root, ".lando.local.yml"), content);
};

const landofile = `name: feature
services:
  web:
    type: compose
    image: alpine
    volumes: [/data]
events:
  pre-destroy:
    - service: web
      cmd: backup
`;

const exercise = Effect.fnUntraced(function* (
  argv: readonly string[] | "library",
  answers: readonly boolean[],
  interrupted = true,
) {
  const source = yield* storageTestApp;
  const { linked, worktree } = yield* Effect.promise(async () =>
    prepareLinkedWorktree(source, await realpath(source.root), landofile),
  );
  return yield* atApp(
    worktree,
    Effect.gen(function* () {
      if (interrupted) {
        const digest = "a".repeat(64);
        const seed = {
          appRoot: AbsolutePath.make(linked),
          name: "feature",
          request: digest,
          source: digest,
          target: digest,
        };
        yield* advanceProvision(seed, { operation: "stage" });
        yield* advanceProvision(seed, { operation: "begin" });
      }
      const state = Effect.all({
        volumes: source.provider.provider.listVolumes({}),
        apps: listAppWorktrees(),
      });
      const before = yield* state;
      const prompts: ConfirmSpec[] = [];
      const destroy =
        argv === "library"
          ? destroyAppWorktree<never, never>({ name: "feature", volumes: true })
          : worktreeDestroySpec.run(
              compiledCommandInputFromArgv(worktreeDestroySpec.id, ["feature", ...argv]),
            );
      const result = yield* destroy.pipe(
        Effect.provideService(InteractionService, {
          ...makeTestInteractionService().service,
          isInteractive: Effect.succeed(true),
          confirm: (spec) =>
            Effect.sync(() => {
              prompts.push(spec);
              return answers[prompts.length - 1] ?? false;
            }),
        }),
        Effect.updateService(CliInvocation, (invocation) => ({ ...invocation, env: worktree.host.env })),
        Effect.provideService(HostEnvironment, { ...process.env, ...worktree.host.env }),
        Effect.result,
      );
      const events = yield* EventService;
      const warnings = yield* events.query("message.warn");
      const teardown = yield* events.query("pre-destroy");
      return { result, prompts, warnings, teardown, before, after: yield* state };
    }),
  );
});

test.each([{ argv: ["--volumes"] }, { argv: ["--purge", "--remove-git-worktree", "--force"] }])(
  "worktree destroy $argv cannot skip an interrupted seed's backup on generic approval alone",
  async ({ argv }) => {
    const { result, prompts, warnings, teardown, before, after } = await Effect.runPromise(
      Effect.scoped(exercise(argv, [true, false])),
    );
    expect(before.volumes).toHaveLength(1);
    expect(before.apps.worktrees.find(({ name }) => name === "feature")).toMatchObject({
      status: "active",
      provisioning: { phase: "writing" },
    });
    const warning = warnings.find(({ code }) => code === "LANDO_EVENTS_SKIPPED");
    if (!warning?.remediation || !warning.context?.reason) throw new Error("Missing seed warning");
    expect(warning.remediation).toContain("lando worktree:list");
    expect(result).toMatchObject({
      failure: {
        _tag: "LandofileEventsSkippedError",
        reason: warning.context.reason,
        remediation: warning.remediation,
      },
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.default).toBe(false);
    expect(prompts[1]?.message).toContain(warning.remediation);
    expect(prompts[1]?.message).toContain(warning.context.reason);
    expect(teardown).toBeEmpty();
    expect(after).toEqual(before);
  },
  15_000,
);

test.each([
  { label: "separate approval", argv: ["--volumes"], answers: [true, true], interrupted: true },
  { label: "explicit --yes", argv: ["--volumes", "--yes", "--format=json"], answers: [], interrupted: true },
  { label: "library request", argv: "library", answers: [], interrupted: true },
  { label: "available backup", argv: ["--volumes"], answers: [true], interrupted: false },
] as const)(
  "worktree destroy removes data without extra prompts: $label",
  async ({ argv, answers, interrupted }) => {
    const { result, prompts, after } = await Effect.runPromise(
      Effect.scoped(exercise(argv, answers, interrupted)),
    );
    expect(result).toMatchObject({ success: { dataVolumesRemoved: true } });
    expect(prompts).toHaveLength(answers.length);
    expect(after.volumes).toBeEmpty();
  },
  15_000,
);

test("worktree destroy recovers a stranded folder before confirmation and under the repository lock", async () => {
  const outcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* storageTestApp;
        const plainLandofile =
          "name: feature\nservices:\n  web:\n    type: compose\n    image: alpine\n    volumes: [/data]\n";
        const { linked, worktree } = yield* Effect.promise(async () =>
          prepareLinkedWorktree(source, await realpath(source.root), plainLandofile),
        );
        yield* Effect.promise(() => rm(join(linked, "uncommitted.txt")));
        const entries = yield* Effect.promise(() => readdir(linked).then((names) => names.sort()));
        const parent = yield* Effect.promise(() => realpath(dirname(linked)));
        let hidden: string | undefined;
        const destroy = (options: { yes: boolean; decline?: boolean }) =>
          Effect.gen(function* () {
            const argv = [linked, "--remove-git-worktree", ...(options.yes ? ["--yes"] : [])];
            let prompted = false;
            const command = worktreeDestroySpec
              .run(compiledCommandInputFromArgv(worktreeDestroySpec.id, argv))
              .pipe(
                Effect.updateService(CliInvocation, (invocation) => ({
                  ...invocation,
                  env: worktree.host.env,
                })),
                Effect.provideService(HostEnvironment, { ...process.env, ...worktree.host.env }),
                Effect.result,
              );
            const result = options.decline
              ? yield* command.pipe(
                  Effect.provideService(InteractionService, {
                    ...makeTestInteractionService().service,
                    isInteractive: Effect.succeed(true),
                    confirm: () =>
                      Effect.sync(() => {
                        prompted = true;
                        return false;
                      }),
                  }),
                )
              : yield* command;
            return { result, prompted };
          });
        const originalRename = fs.rename;
        const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
          const result = await originalRename(from, to);
          if (hidden === undefined && basename(String(from)) === basename(linked)) {
            hidden = join(parent, basename(String(to)));
            throw Object.assign(new Error("simulated kill after move"), { code: "EIO" });
          }
          return result;
        });
        let first: Effect.Success<ReturnType<typeof destroy>>;
        try {
          first = yield* atApp(worktree, destroy({ yes: true }));
        } finally {
          renameSpy.mockRestore();
        }
        if (hidden === undefined) throw new Error("The removal folder was not found.");
        const hiddenPath = hidden;
        const afterKill = {
          pathExists: yield* Effect.promise(() => exists(linked)),
          hiddenExists: yield* Effect.promise(() => exists(hiddenPath)),
        };
        const declined = yield* atApp(worktree, destroy({ yes: false, decline: true }));
        const declinedEntries = yield* Effect.promise(() => readdir(linked).then((names) => names.sort()));
        const listed = yield* Effect.promise(async () => {
          const result = Bun.spawnSync(["git", "worktree", "list", "--porcelain"], {
            cwd: worktree.root,
          });
          return result.stdout.toString();
        });
        yield* Effect.promise(() => rename(linked, hiddenPath));
        const locked = yield* atApp(
          worktree,
          Effect.gen(function* () {
            const access = yield* PrivateFileAccessService;
            const lockedSignal = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const lockFiber = yield* Effect.forkChild(
              Effect.scoped(
                acquireAdvisoryLockAt(resolve(worktree.root, ".git", "lando-worktrees.lck"), "app-worktree", {
                  resource: "the Git worktree repository",
                  wait: "operation",
                  privateFileAccess: access,
                }).pipe(
                  Effect.andThen(Deferred.succeed(lockedSignal, undefined)),
                  Effect.andThen(Deferred.await(release)),
                ),
              ).pipe(Effect.result),
            );
            yield* Deferred.await(lockedSignal);
            const waiting = yield* Deferred.make<void>();
            const events = yield* EventService;
            const destroyFiber = yield* Effect.forkChild(
              destroy({ yes: true }).pipe(
                Effect.provideService(EventService, {
                  ...events,
                  publish: (event) =>
                    event._tag === "lock.wait"
                      ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(events.publish(event)))
                      : events.publish(event),
                }),
              ),
            );
            yield* Deferred.await(waiting);
            const held = {
              pathExists: yield* Effect.promise(() => exists(linked)),
              hiddenExists: yield* Effect.promise(() => exists(hiddenPath)),
            };
            yield* Deferred.succeed(release, undefined);
            const exited = yield* Fiber.await(destroyFiber);
            yield* Fiber.await(lockFiber);
            return { held, exited };
          }),
        );
        return {
          first,
          afterKill,
          declined,
          declinedEntries,
          entries,
          listed,
          locked,
          linked,
          linkedExists: yield* Effect.promise(() => exists(linked)),
          hiddenExists: yield* Effect.promise(() => exists(hiddenPath)),
        };
      }),
    ),
  );
  expect(outcome.first.result).toMatchObject({ _tag: "Failure" });
  expect(outcome.afterKill).toEqual({ pathExists: false, hiddenExists: true });
  expect(outcome.declined.prompted).toBe(true);
  expect(outcome.declined.result).toMatchObject({
    _tag: "Failure",
    failure: { reason: "declined" },
  });
  expect(outcome.declinedEntries).toEqual(outcome.entries);
  expect(outcome.listed).toContain(`worktree ${outcome.linked}`);
  expect(outcome.listed).not.toContain("prunable");
  expect(outcome.locked.held).toEqual({ pathExists: false, hiddenExists: true });
  expect(outcome.locked.exited).toMatchObject({ _tag: "Success" });
  expect(outcome.locked.exited).toMatchObject({
    value: { result: { _tag: "Success" } },
  });
  expect(outcome.linkedExists).toBe(false);
  expect(outcome.hiddenExists).toBe(false);
}, 30_000);

test.each(["feature", "feature-app"] as const)(
  "worktree destroy recovers a stranded folder selected by %s",
  async (name) => {
    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* storageTestApp;
          const plainLandofile =
            "name: feature\nservices:\n  web:\n    type: compose\n    image: alpine\n    volumes: [/data]\n";
          const { linked, worktree } = yield* Effect.promise(async () =>
            prepareLinkedWorktree(source, await realpath(source.root), plainLandofile),
          );
          yield* Effect.promise(async () => {
            await writeWorktreeLocal(linked, "feature-app");
            await fs.mkdir(join(worktree.root, ".git", "info"), { recursive: true });
            await fs.appendFile(join(worktree.root, ".git", "info", "exclude"), ".lando.local.yml\n");
          });
          yield* Effect.promise(() => rm(join(linked, "uncommitted.txt")));
          const parent = yield* Effect.promise(() => realpath(dirname(linked)));
          let hidden: string | undefined;
          const destroy = (target: string) =>
            worktreeDestroySpec
              .run(
                compiledCommandInputFromArgv(worktreeDestroySpec.id, [
                  target,
                  "--remove-git-worktree",
                  "--yes",
                ]),
              )
              .pipe(
                Effect.updateService(CliInvocation, (invocation) => ({
                  ...invocation,
                  env: worktree.host.env,
                })),
                Effect.provideService(HostEnvironment, { ...process.env, ...worktree.host.env }),
                Effect.result,
              );
          const originalRename = fs.rename;
          const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
            const result = await originalRename(from, to);
            if (hidden === undefined && basename(String(from)) === basename(linked)) {
              hidden = join(parent, basename(String(to)));
              throw Object.assign(new Error("simulated kill after move"), { code: "EIO" });
            }
            return result;
          });
          let first: Effect.Success<ReturnType<typeof destroy>>;
          try {
            first = yield* atApp(worktree, destroy(linked));
          } finally {
            renameSpy.mockRestore();
          }
          if (hidden === undefined) throw new Error("The removal folder was not found.");
          const hiddenPath = hidden;
          const stranded = {
            pathExists: yield* Effect.promise(() => exists(linked)),
            hiddenExists: yield* Effect.promise(() => exists(hiddenPath)),
          };
          const retried = yield* atApp(worktree, destroy(name));
          return {
            first,
            stranded,
            retried,
            linkedExists: yield* Effect.promise(() => exists(linked)),
            hiddenExists: yield* Effect.promise(() => exists(hiddenPath)),
          };
        }),
      ),
    );
    expect(outcome.first).toMatchObject({ _tag: "Failure" });
    expect(outcome.stranded).toEqual({ pathExists: false, hiddenExists: true });
    expect(outcome.retried).toMatchObject({ _tag: "Success" });
    expect(outcome.linkedExists).toBe(false);
    expect(outcome.hiddenExists).toBe(false);
  },
  30_000,
);
