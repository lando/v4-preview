import { describe, expect, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { Effect, Exit } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { type Machine, NEW, OLD, database, makeMachine } from "./data-migration-support.ts";

const NEWER = "12.3";
const OLDER = "10.6";
const relaunches = [
  ["restart", restartApp],
  ["rebuild", rebuildApp],
] as const;

const run = async (
  operation: typeof restartApp | typeof rebuildApp,
  command: ReturnType<Machine["command"]>,
) => {
  const exit = await Effect.runPromiseExit(operation({}, command.target).pipe(Effect.provide(command.layer)));
  return Exit.isSuccess(exit)
    ? { changes: exit.value.dataVersionChanges }
    : failureOutcomeFromCause(exit.cause);
};

describe.each([
  ["in place", { upgrade: "in-place" }],
  ["by a move", {}],
  ["by a move into an image Lando builds", { built: true }],
] as const)("a database upgraded %s whose image a step replaces after its restore point", (_name, input) => {
  describe.each(relaunches)("on %s", (_operation, operation) => {
    test.each(["post-stop", "pre-start"] as const)(
      "uses the one restore point for the version that %s brought",
      async (event) => {
        const machine = makeMachine(input);
        const command = machine.command({ to: NEW, retag: { event, to: NEWER } });
        const outcome = await run(operation, command);

        expect(outcome).toEqual({
          changes: [{ service: database, from: OLD, to: NEWER, restorePoint: "point-1" }],
        });
        expect(machine.world.data).toEqual({ version: NEWER, rows: "all rows" });
        expect(machine.world.actions.filter((action) => action === "snapshot")).toHaveLength(1);
        expect(command.infos().filter((body) => body.startsWith("Saved restore point"))).toHaveLength(1);
        expect(command.infos().filter((body) => body.includes("point-1 is available"))).toHaveLength(1);
      },
    );

    test("names the saved point once when the image is the old version again", async () => {
      const machine = makeMachine(input);
      const command = machine.command({ to: NEW, retag: { event: "post-stop", to: OLD } });

      expect(await run(operation, command)).toEqual({ changes: undefined });
      expect(machine.world.data).toEqual({ version: OLD, rows: "all rows" });
      expect([...machine.world.snapshots.keys()].map(String)).toEqual(["point-1"]);
      expect(command.infos().filter((body) => body.includes("point-1"))).toEqual([
        `Saved restore point point-1 for ${database}.`,
      ]);
    });

    const aboutPoint = (command: ReturnType<Machine["command"]>) =>
      command.infos().filter((body) => body.includes("point-1") && !body.startsWith("Saved restore point"));

    test("resumes the original and removes the point once when the image is too old for the data", async () => {
      const machine = makeMachine(input);
      const command = machine.command({ to: NEW, retag: { event: "post-stop", to: OLDER } });
      const outcome = await run(operation, command);

      expect(outcome).toMatchObject({
        error: { _tag: "ServiceDataVersionError", dataVersion: { imageVersion: OLDER } },
        failureContext: { discardedRestorePointIds: ["point-1"] },
      });
      expect(machine.world.container).toMatchObject({ id: "old", status: "running" });
      expect(machine.world.snapshots.size).toBe(0);
      expect(aboutPoint(command)).toEqual([expect.stringContaining("Removed unused restore point point-1")]);
    });

    test("resumes the original when the change to the replaced image fails before it began", async () => {
      const machine = makeMachine(input);
      const command = machine.command({
        to: NEW,
        retag: { event: "post-stop", to: NEWER },
        at: "upgrade" in input ? "before-apply" : "dump",
      });
      const outcome = await run(operation, command);

      expect(outcome).toMatchObject({ failureContext: { discardedRestorePointIds: ["point-1"] } });
      expect(machine.world.container).toMatchObject({ id: "old", status: "running" });
      expect(machine.world.data).toEqual({ version: OLD, rows: "all rows" });
      expect(aboutPoint(command)).toEqual([expect.stringContaining("Removed unused restore point point-1")]);
    });

    test("keeps the point in a refusal that cannot resume the original", async () => {
      const machine = makeMachine(input);
      const command = machine.command({
        to: NEW,
        retag: { event: "post-stop", to: OLDER, removesContainer: true },
      });
      const outcome = await run(operation, command);

      expect(outcome).toMatchObject({
        error: { _tag: "ServiceDataVersionError", dataVersion: { imageVersion: OLDER } },
        failureContext: { restorePointIds: ["point-1"] },
      });
      expect(machine.world.snapshots.size).toBe(1);
      expect(aboutPoint(command)).toEqual([expect.stringContaining("Kept restore point point-1")]);
    });

    test("keeps the point once when the new container fails", async () => {
      const machine = makeMachine(input);
      const command = machine.command({
        to: NEW,
        retag: { event: "post-stop", to: NEWER, removesContainer: true },
        at: "replacement",
      });
      const outcome = await run(operation, command);

      expect(outcome).toMatchObject({ failureContext: { restorePointIds: ["point-1"] } });
      expect(machine.world.snapshots.size).toBe(1);
      expect(aboutPoint(command)).toEqual([
        expect.stringContaining(
          "upgrade" in input ? "Kept restore point point-1" : `now has its data in MariaDB ${NEWER}`,
        ),
      ]);
    });
  });
});
