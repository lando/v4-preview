import { expect, setDefaultTimeout, test } from "bun:test";
import { exists, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { withLocalFixture } from "./local-adapters-fixture.ts";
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

const removeUntil = async (parent: string, folder: string, point: CrashPoint) => {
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
  const [stderr] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (child.signalCode !== "SIGKILL") throw new Error(`The removal did not reach its end: ${stderr}`);
};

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
          expect(await exists(dirname(folder))).toBe(false);
          expect(git(projectRoot, "rev-parse", ref)).toBe(head);
          git(projectRoot, "cat-file", "-e", `${side}^{commit}`);
          expect(git(projectRoot, "for-each-ref", "--contains", side, "--format=%(refname)")).toBe(
            `${ref}.${side}`,
          );
          const { openLocalWorkspaces, whereAmI } = await import("../../src/workspaces/local.ts");
          await Effect.runPromise(
            next.provide(
              Effect.flatMap(Effect.flatMap(whereAmI(projectRoot), openLocalWorkspaces), (local) =>
                local.create({ name: workspace, ...claim }),
              ),
            ),
          );
        },
      );
    }));
