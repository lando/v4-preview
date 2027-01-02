import { exists, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { withLocalFixture } from "./local-adapters-fixture.ts";
import { removalContext } from "./removal-fixture.ts";

/** Where a removal dies. Trees are named by the start of their label. */
export type CrashPoint =
  | { readonly git: string; readonly after?: true; readonly times?: number }
  | { readonly tree: string; readonly event: "task.tree.start" | "task.tree.complete" }
  | { readonly runtime: "whole" | "half" }
  /** Writes `reached` when the app is about to go, and dies there or after the removal, as `go` says. */
  | { readonly runtime: "held" };

/** Removes a workspace, until its process kills itself at the crash point. */
if (import.meta.main) {
  const [parent = "", folder = "", encoded = ""] = process.argv.slice(2);
  const point = JSON.parse(encoded) as CrashPoint;
  const die = () => process.kill(process.pid, "SIGKILL");
  let tree: unknown;
  let dying = async () => {};
  let left = "git" in point ? (point.times ?? 1) : 0;
  await withLocalFixture(
    {
      parent,
      services: "  web:\n    type: nginx\n",
      routes: false,
      database: true,
      onEvent: (event) => {
        if (!("tree" in point)) return;
        if (event._tag === "task.tree.start" && String(event.label).startsWith(point.tree))
          tree = event.parentId;
        if (tree !== undefined && event._tag === point.event && event.parentId === tree) die();
      },
      beforeBringDown: Effect.suspend(() =>
        "runtime" in point ? Effect.promise(() => dying()) : Effect.void,
      ),
    },
    async (fixture) => {
      const { remove } = removalContext(fixture, folder);
      dying = async () => {
        if ("runtime" in point && point.runtime === "half") {
          fixture.appliedPlans.length = 0;
          await Effect.runPromise(fixture.saveRuntime);
        }
        if ("runtime" in point && point.runtime === "held") {
          await writeFile(join(parent, "reached"), "");
          while (!(await exists(join(parent, "go")))) await Bun.sleep(20);
          if ((await Bun.file(join(parent, "go")).text()) === "finish") return;
        }
        die();
      };
      await Effect.runPromise(
        remove({
          ...("git" in point
            ? {
                race: {
                  at: point.git,
                  times: left,
                  ...(point.after === undefined ? {} : { after: point.after }),
                  run: async () => {
                    left -= 1;
                    if (left === 0) die();
                  },
                },
              }
            : {}),
        }),
      );
      // What it removed for the other process has to stay as it is.
      if ("runtime" in point) die();
    },
  );
}
