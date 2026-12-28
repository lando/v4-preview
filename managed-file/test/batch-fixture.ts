import { onTestFinished } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, ManagedRuntime, type Scope } from "effect";
import { removeFixtureRoot } from "../../scripts/test-fixture-cleanup.ts";
import { type BatchOptions, makeManagedFileBatches } from "../src/batch.ts";

const fileAccess = (
  run: (effect: Effect.Effect<void, never, PrivateFileAccessService>) => Promise<void>,
): PrivateFileAccess => ({
  enforce: (path) =>
    run(Effect.flatMap(PrivateFileAccessService, (access) => Effect.promise(() => access.enforce(path)))),
  verify: (path) =>
    run(Effect.flatMap(PrivateFileAccessService, (access) => Effect.promise(() => access.verify(path)))),
});

/** Starts a PowerShell process for every call on Windows. Inside `fixture()`, use its `fileAccess` instead. */
export const ownerOnlyFileAccess = fileAccess((effect) =>
  Effect.runPromise(Effect.provide(effect, PrivateFileAccessService.layer)),
);

/** A test can leave a folder nobody can delete from. */
const makeWritable = async (directory: string): Promise<void> => {
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await makeWritable(join(directory, entry.name));
};

/** A batch in its own temp folder. When the test ends, its processes are killed and the folder is removed. */
export const fixture = async (
  checkpoint?: BatchOptions["checkpoint"],
  privateFileAccess?: PrivateFileAccess,
) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-batch-")));
  const access = ManagedRuntime.make(PrivateFileAccessService.layer);
  const ownFileAccess = fileAccess(access.runPromise);
  const children: Bun.Subprocess<"ignore", "pipe", "inherit">[] = [];
  // Registered per test: a module-level hook would only run for the first file that imports this one.
  onTestFinished(async () => {
    for (const child of children) child.kill("SIGKILL");
    await Promise.all(children.map((child) => child.exited));
    await access.dispose();
    if (process.platform !== "win32") await makeWritable(root);
    await removeFixtureRoot(root);
  });
  const appRoot = join(root, "app");
  const dataRoot = join(root, "data");
  await mkdir(appRoot);
  await mkdir(dataRoot);
  return {
    root,
    appRoot,
    dataRoot,
    fileAccess: ownFileAccess,
    /** Resolves once the process has written to stdout, and fails if it ends before that. */
    spawn: async (command: string[], cwd?: string) => {
      const child = Bun.spawn(command, {
        ...(cwd === undefined ? {} : { cwd }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
      });
      children.push(child);
      const { done } = await child.stdout.getReader().read();
      if (done) throw new Error(`The process ended before it was ready, with status ${await child.exited}.`);
      return child;
    },
    batches: makeManagedFileBatches({
      journalRoot: () => dataRoot,
      ...(checkpoint === undefined ? {} : { checkpoint }),
      privateFileAccess: privateFileAccess ?? ownFileAccess,
    }),
  };
};
export const scoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect));

export const failure = async <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<E> => {
  const result = await scoped(Effect.result(effect));
  if (result._tag === "Success") throw new Error("Expected a typed failure");
  return result.failure;
};
