import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import { exists, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Effect } from "effect";
import { openLocalWorkspaceReads, openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";
import type { CrashPoint } from "./removal-crash-child.ts";
import { claim, removalContext, withWorkspace, workspace } from "./removal-fixture.ts";

setDefaultTimeout(60_000);

type Crash = {
  readonly point: CrashPoint;
  /** What the killed process still had time for. */
  readonly leaves?: (folder: string, id: string) => Promise<void>;
};

/** The names that a killed removal leaves on disk, so a later Lando has to find them too. */
const hidden = (folder: string, identity: string) =>
  join(
    dirname(folder),
    `.lando-${new Bun.CryptoHasher("sha256").update(identity).digest("hex").slice(0, 12)}`,
  );

/** What is left beside the project of a workspace, under its own name or a hidden one. */
const beside = async (folder: string) =>
  (await readdir(dirname(folder))).filter((name) => name.startsWith(".lando-") || name === basename(folder));

const crashes: Readonly<Record<string, Crash>> = {
  "before the first bundle": { point: { git: "bundle" } },
  "after the objects arrived": { point: { git: "index-pack", after: true } },
  "after the first ref was written": {
    point: { git: "update-ref", after: true },
  },
  "between two tips": { point: { git: "update-ref", times: 2 } },
  "after the commits came home": {
    point: { tree: "Save the commits", event: "task.tree.complete" },
  },
  "before the first container goes": {
    point: { tree: "Destroy", event: "task.tree.start" },
  },
  "while the app goes": { point: { runtime: "whole" } },
  "with only the volumes left": { point: { runtime: "half" } },
  "after the app is gone": {
    point: { tree: "Destroy", event: "task.tree.complete" },
  },
  "before the folder moves": {
    point: { tree: "Delete the folder", event: "task.tree.start" },
  },
  "with the folder at its removal name": {
    point: { tree: "Delete the folder", event: "task.tree.start" },
    leaves: (folder, id) => rename(folder, hidden(folder, JSON.stringify(["removal", id]))),
  },
  "with half the folder at its disposable name": {
    point: { tree: "Delete the folder", event: "task.tree.start" },
    leaves: async (folder, id) => {
      await rename(folder, hidden(folder, id));
      await rm(join(hidden(folder, id), ".git", "HEAD"));
    },
  },
  "after the folder is gone": {
    point: { tree: "Delete the folder", event: "task.tree.complete" },
  },
};

/** Nothing that is left of the old workspace may be in the way of a new one with its name. */
const createAgain = (fixture: LocalFixture) =>
  Effect.runPromise(
    fixture.provide(
      Effect.flatMap(Effect.flatMap(whereAmI(fixture.projectRoot), openLocalWorkspaces), (local) =>
        local.create({ name: workspace, ...claim }),
      ),
    ),
  );

const startRemoval = (parent: string, folder: string, point: CrashPoint) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      join(import.meta.dir, "../../../scripts/test-preload.ts"),
      join(import.meta.dir, "removal-crash-child.ts"),
      parent,
      folder,
      JSON.stringify(point),
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  onTestFinished(() => child.kill("SIGKILL"));
  const ended = Promise.all([new Response(child.stderr).text(), child.exited]).then(([stderr]) => ({
    stderr,
    killed: child.signalCode === "SIGKILL",
  }));
  return { child, ended };
};

const removeUntil = async (parent: string, folder: string, point: CrashPoint) => {
  const { stderr, killed } = await startRemoval(parent, folder, point).ended;
  if (!killed) throw new Error(`The removal did not reach its end: ${stderr}`);
};

/** A removal in another process that holds the workspace until it is told how to end. */
const holdRemoval = async (parent: string, folder: string) => {
  const { child, ended } = startRemoval(parent, folder, { runtime: "held" });
  while (!(await exists(join(parent, "reached")))) {
    if (child.exitCode !== null) throw new Error(`The removal ended early: ${(await ended).stderr}`);
    await Bun.sleep(20);
  }
  return async (end: "die" | "finish") => {
    // In one step, so that the other process never reads half of it.
    await writeFile(join(parent, "going"), end);
    await rename(join(parent, "going"), join(parent, "go"));
    expect(await ended).toMatchObject({ killed: true });
  };
};

const busy = {
  _tag: "WorkspaceAdmissionError",
  reason: "busy",
  context: { receipt: { delivery: "unknown" } },
};

for (const end of ["die", "finish"] as const)
  test(`the same command finds the removal behind requests that were told to wait, when it had to ${end}`, () =>
    withWorkspace({}, async ({ fixture, folder, commit, refused, local, ref }) => {
      const { parent, clientPath, git, projectRoot } = fixture;
      const head = await commit("one");
      let release: Awaited<ReturnType<typeof holdRemoval>> | undefined;
      // The other removal starts while this one waits for its answer.
      const second = await refused({
        confirm: () =>
          Effect.promise(async () => {
            release = await holdRemoval(parent, folder);
            return [];
          }),
      });
      expect(second).toMatchObject(busy);
      const stop = await Effect.runPromise(Effect.flip(fixture.provide(local.stop({ workspace }))));
      expect(stop).toMatchObject(busy);
      const client = await Bun.file(clientPath).text();
      await release?.(end);
      // The other command died after it had removed everything, before it wrote down the answer.
      if (end === "finish") await writeFile(clientPath, client);

      await withLocalFixture(
        { parent, services: "  web:\n    type: nginx\n", routes: false, database: true },
        async (next) => {
          if (end === "die") {
            const reads = await Effect.runPromise(next.provide(openLocalWorkspaceReads(next.projectRoot)));
            const status = await Effect.runPromise(next.provide(reads.status(workspace)));
            expect(status.pending).toMatchObject({ method: "remove", delivery: "unfinished" });
            const waited = await Effect.runPromise(
              next.provide(reads.status(workspace, Object(stop).context.receipt.requestId)),
            );
            expect(waited.pending?.method).toBe("stop");
          }
          const { removed, row } = removalContext(next, folder);
          const { result } = await removed();
          expect(result.receipt).toMatchObject({ method: "remove", delivery: "settled" });
          expect(result.receipt?.requestId).not.toBe(Object(second).context.receipt.requestId);
          expect(await row()).toBeUndefined();
          expect(await beside(folder)).toEqual([]);
          expect(git(projectRoot, "rev-parse", ref)).toBe(head);
          await createAgain(next);
        },
      );
    }));

for (const [name, { point, leaves }] of Object.entries(crashes))
  test(`the same command finishes a removal killed ${name}`, () =>
    withWorkspace({}, async ({ fixture, folder, commit, row }) => {
      const { git, projectRoot, parent } = fixture;
      const head = await commit("one");
      git(folder, "switch", "-qc", "side", "HEAD~1");
      const side = await commit("two");
      git(folder, "switch", "-q", workspace);
      const id = (await row())?.id ?? "";

      await removeUntil(parent, folder, point);
      await leaves?.(folder, id);

      await withLocalFixture(
        { parent, services: "  web:\n    type: nginx\n", routes: false, database: true },
        async (next) => {
          const { removed, row, ref } = removalContext(next, folder);
          const { result } = await removed();
          // With the folder, the name is gone too.
          const hasFolder = result.removed.includes(folder);
          expect(result.kept).toEqual([
            { name: hasFolder ? "refs/heads/side" : side.slice(0, 7), commit: side, ref: `${ref}.${side}` },
          ]);
          expect(await row()).toBeUndefined();
          expect(next.appliedPlans).toEqual([]);
          expect(next.volumes.size).toBe(0);
          expect(await beside(folder)).toEqual([]);
          expect(git(projectRoot, "rev-parse", ref)).toBe(head);
          git(projectRoot, "cat-file", "-e", `${side}^{commit}`);
          expect(git(projectRoot, "for-each-ref", "--contains", side, "--format=%(refname)")).toBe(
            `${ref}.${side}`,
          );
          await createAgain(next);
        },
      );
    }));
