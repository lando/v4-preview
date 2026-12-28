import { describe, expect, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { AppId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Exit } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { type Machine, NEW, OLD, database, makeMachine } from "./data-migration-support.ts";

type Run = typeof startApp | typeof restartApp | typeof rebuildApp;

const run = async (
  operation: Run,
  command: ReturnType<Machine["command"]>,
  options: Parameters<typeof startApp>[0] = {},
) => {
  const exit = await Effect.runPromiseExit(
    operation(options, command.target).pipe(Effect.provide(command.layer)),
  );
  return Exit.isSuccess(exit)
    ? { changes: exit.value.dataVersionChanges }
    : { error: failureOutcomeFromCause(exit.cause).error };
};

/** Drops the version from the record of the last start, which then says only which image ran. */
const forgetVersion = ({ world }: Machine) => {
  const db = world.applied?.services[database];
  if (world.applied === undefined || db?.dataVersion?.series === undefined)
    throw new Error("fixture requires an applied database");
  const { image: _image, ...series } = db.dataVersion.series;
  world.applied = makeAppPlanFixture({
    ...world.applied,
    services: { [database]: { ...db, dataVersion: { ...db.dataVersion, series } } },
    primaryService: world.applied.primaryService,
  });
};

const relaunches = [
  ["restart", restartApp, {}],
  ["restart -s", restartApp, { services: [database] }],
  ["rebuild", rebuildApp, {}],
  ["rebuild -s", rebuildApp, { services: [database] }],
] as const;

describe.each([
  ["from a tag", false],
  ["from a Dockerfile", true],
])("a database %s whose version nothing could read while it ran", (_source, built) => {
  describe.each(relaunches)("%s", (_name, operation, options) => {
    test.each(["no record", "exec fails", "restarting", "paused"] as const)(
      "moves older data once it is stopped (%s)",
      async (hidden) => {
        const machine = makeMachine({ built });
        forgetVersion(machine);
        machine.world.hidden = hidden;
        const command = machine.command({ to: NEW });
        const { changes } = await run(operation, command, options);

        expect(changes).toEqual([{ service: database, from: OLD, to: NEW, restorePoint: "point-1" }]);
        expect(machine.world.data).toEqual({ version: NEW, rows: "all rows" });
        expect(machine.world.snapshots.size).toBe(1);
        expect(command.warnings()).toEqual([]);
      },
    );

    test("refuses newer data with its restore point, and a start then says the same", async () => {
      const machine = makeMachine({ built });
      await run(startApp, machine.command({ to: NEW }));
      machine.world.hidden = "exec fails";
      const command = machine.command({ to: OLD });
      const refusal = {
        _tag: "ServiceDataVersionError",
        dataVersion: { direction: "downgrade", dataVersion: NEW, imageVersion: OLD },
        restorePoint: { id: "point-1" },
      };
      const { error } = await run(operation, command, options);

      expect(error).toMatchObject(refusal);
      expect(command.warnings()).toEqual([]);
      expect(machine.world.container?.status).not.toBe("running");
      expect((await run(startApp, machine.command({ to: OLD }))).error).toMatchObject(refusal);
      expect(machine.world.data).toEqual({ version: NEW, rows: "all rows" });
    });

    test("says nothing when the stopped data matches", async () => {
      const machine = makeMachine({ built, data: { version: NEW, rows: "all rows" } });
      forgetVersion(machine);
      machine.world.hidden = "no record";
      const command = machine.command({ to: NEW });

      expect(await run(operation, command, options)).toEqual({ changes: undefined });
      expect(command.warnings()).toEqual([]);
    });

    test("warns once when the stopped data does not say its version either", async () => {
      const machine = makeMachine({ built, data: { version: NEW, rows: "all rows" } });
      forgetVersion(machine);
      machine.world.unreadable = true;
      const command = machine.command({ to: NEW });

      expect(await run(operation, command, options)).toEqual({ changes: undefined });
      expect(command.warnings()).toHaveLength(1);
    });
  });

  test.each(relaunches.filter(([name]) => !name.endsWith("-s")))(
    "%s moves the data of the app's earlier name",
    async (_name, operation) => {
      const machine = makeMachine({ built });
      forgetVersion(machine);
      const { applied } = machine.world;
      if (applied === undefined) throw new Error("fixture requires an applied plan");
      machine.world.applied = makeAppPlanFixture({
        ...applied,
        id: AppId.make("earlier"),
        name: "earlier",
        primaryService: applied.primaryService,
      });
      machine.world.hidden = "no record";
      const command = machine.command({ to: NEW });
      const { changes, error } = await run(operation, command);

      expect(error).toBeUndefined();
      expect(changes).toEqual([{ service: database, from: OLD, to: NEW, restorePoint: "point-1" }]);
      expect(command.warnings()).toEqual([]);
    },
  );

  test("a start that leaves it running warns once", async () => {
    const machine = makeMachine({ built, data: { version: NEW, rows: "all rows" } });
    forgetVersion(machine);
    machine.world.hidden = "exec fails";
    const command = machine.command({ to: NEW });

    expect(await run(startApp, command)).toEqual({ changes: undefined });
    expect(command.warnings()).toHaveLength(1);
  });
});
