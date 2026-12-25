import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dataHelperImage } from "@lando/container-runtime/data-plane";
import { failureOutcomeFromCause, taggedErrorJson } from "@lando/sdk/command-result";
import { AbsolutePath, type InlineMountPlan, PortablePath, type ServicePlan } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { databaseMigrationUnsettled } from "@lando/state-store/database-migration";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import {
  HELD_SECRET,
  type Machine,
  NEW,
  OLD,
  STAGING,
  type Window,
  contract,
  database,
  makeMachine,
  other,
} from "./data-migration-support.ts";
import { imageIdOf } from "./data-version-support.ts";

type Command = ReturnType<Machine["command"]>;

const start = (command: Command, options: Parameters<typeof startApp>[0] = {}) =>
  Effect.runPromise(startApp(options, command.target).pipe(Effect.provide(command.layer)));
const fail = async (command: Command, options: Parameters<typeof startApp>[0] = {}) => {
  const exit = await Effect.runPromiseExit(
    startApp(options, command.target).pipe(Effect.provide(command.layer)),
  );
  if (Exit.isSuccess(exit)) throw new Error("expected the start to fail");
  return failureOutcomeFromCause(exit.cause);
};
/** Runs the start until it reaches the window, then interrupts it as Ctrl-C does. */
const cancel = async (machine: Machine, at: Window) => {
  const reached = Deferred.makeUnsafe<void>();
  const command = machine.command({
    to: NEW,
    at,
    what: "hang",
    reached: Deferred.succeed(reached, undefined).pipe(Effect.asVoid),
  });
  const fiber = Effect.runFork(startApp({}, command.target).pipe(Effect.provide(command.layer)));
  await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("4 seconds")));
  await Effect.runPromise(Fiber.interrupt(fiber));
  return command.infos();
};
const unsettled = (machine: Machine) =>
  Effect.runPromise(databaseMigrationUnsettled(machine.stateStore.service, "version-test-data"));
const text = (error: unknown) => {
  const { message, remediation } = taggedErrorJson(error);
  return `${message}\n${remediation}`;
};

/** Changes the record of what the database last ran as. */
const editApplied = ({ world }: Machine, edit: (service: ServicePlan) => Partial<ServicePlan>) => {
  const db = world.applied?.services[database];
  if (world.applied === undefined || db === undefined) throw new Error("fixture requires an applied plan");
  world.applied = makeAppPlanFixture({
    ...world.applied,
    services: { ...world.applied.services, [database]: { ...db, ...edit(db) } },
    primaryService: world.applied.primaryService,
  });
};

const moved = { version: NEW, rows: "all rows" };
const kept = { version: OLD, rows: "all rows" };
const running = (version: string) => ({ version, status: "running" });

/** The next plain start must get the user where they wanted to be, whatever happened before. */
const expectRecovery = async (machine: Machine) => {
  const command = machine.command({ to: NEW });
  await start(command);
  expect(machine.world.data).toEqual(moved);
  expect(machine.world.container).toMatchObject(running(NEW));
  expect(await unsettled(machine)).toBe(false);
  expect(await Effect.runPromise(machine.publication)).toBeNull();
  return command;
};

const launchers = [
  ["start", startApp],
  ["restart", restartApp],
  ["rebuild", rebuildApp],
] as const;

describe("moving a database to a version that cannot open its data", () => {
  test.each(
    launchers.flatMap(([name, run]) =>
      [false, true].map((selected): [string, typeof startApp, boolean] => [name, run, selected]),
    ),
  )("%s moves it, with a restore point first", async (_name, run, selected) => {
    const machine = makeMachine();
    const command = machine.command({ to: NEW });
    const result = await Effect.runPromise(
      run(selected ? { services: [database] } : {}, command.target).pipe(Effect.provide(command.layer)),
    );

    expect(machine.world.data).toEqual(moved);
    expect(machine.world.container).toMatchObject(running(NEW));
    expect([...machine.world.snapshots]).toEqual([["point-1", kept]]);
    expect(result.dataVersionChanges).toEqual([
      { service: "web", from: OLD, to: NEW, restorePoint: "point-1" },
    ]);
    expect(await unsettled(machine)).toBe(false);
    expect(
      machine.world.actions.filter((action) => /^(suspend|snapshot|dump|replace|apply)/u.test(action)),
    ).toEqual(["suspend", "snapshot", "dump", "replace data", "apply web"]);
    expect(command.infos()).toEqual(
      expect.arrayContaining([
        `Moving web from MariaDB ${OLD} to ${NEW} on its existing data.`,
        expect.stringContaining("You can press Ctrl-C while Lando copies the data."),
        expect.stringContaining("Restore point point-1 is available for web."),
      ]),
    );
  });

  test.each([
    ["a stopped container", { container: "exited" }],
    ["no container", { container: "absent" }],
    ["no applied record", { applied: "none" }],
  ] as const)("moves it with %s", async (_name, input) => {
    const machine = makeMachine(input);
    await start(machine.command({ to: NEW }));
    expect(machine.world.data).toEqual(moved);
    expect(machine.world.container).toMatchObject(running(NEW));
    expect(machine.world.snapshots.size).toBe(1);
  });

  test.each(launchers)("%s moves a volume that only its container ties to the app", async (_name, run) => {
    const machine = makeMachine({ adopted: true });
    const command = machine.command({ to: NEW });
    await Effect.runPromise(run({}, command.target).pipe(Effect.provide(command.layer)));
    expect(machine.world.data).toEqual(moved);
  });

  test("runs both commands as the contract says", async () => {
    const machine = makeMachine();
    await start(machine.command({ to: NEW }));

    const [dump, load] = [machine.ran("dump"), machine.ran("load")];
    const versions = { LANDO_DATA_DIR: "/var/lib/mysql", LANDO_DATA_FROM: OLD, LANDO_DATA_TO: NEW };
    expect(dump).toMatchObject({
      image: imageIdOf(OLD),
      entrypoint: ["fake-dump"],
      user: "0:0",
      mounts: [{ store: "version-test-data", target: "/var/lib/mysql" }],
    });
    expect(load).toMatchObject({ image: `mariadb:${NEW}`, entrypoint: ["fake-load"], user: "0:0" });
    expect(dump?.env).toEqual(versions);
    expect(load?.env).toEqual(versions);
    expect(load?.mounts).toEqual([
      {
        type: "volume",
        store: "version-test-data",
        subpath: STAGING,
        target: PortablePath.make("/var/lib/mysql"),
        readOnly: false,
      },
    ]);
  });

  test("gives each command the service's own files it asks for, but no mount around the data", async () => {
    const content = "max_connections=5\n";
    const bind = {
      type: "bind",
      source: "/host/app/conf.d",
      target: PortablePath.make("/etc/conf.d"),
      readOnly: false,
      realization: "passthrough",
    } as const;
    const inline: InlineMountPlan = {
      type: "inline",
      target: PortablePath.make("/etc/server.cnf"),
      readOnly: true,
      content,
      mode: 0o444,
    };
    const data = "/var/lib/mysql";
    const machine = makeMachine({
      mounts: [bind, inline],
      upgrade: {
        ...contract,
        dump: { ...contract.dump, mounts: [inline.target, "/not/mounted", data] },
        load: { ...contract.load, mounts: [bind.target, inline.target, data] },
      },
    });
    const command = machine.command({ to: NEW });
    const read: string[] = [];
    machine.world.onRun = ({ binds = [] }) => {
      for (const { source, target } of binds)
        if (target === inline.target) read.push(readFileSync(source, "utf8"));
    };
    await start(command);

    const [dump, load] = [machine.ran("dump"), machine.ran("load")];
    const attached = { source: expect.any(String), target: inline.target, readOnly: true };
    expect(dump?.binds).toEqual([attached]);
    expect(dump?.mounts).toMatchObject([{ target: data }]);
    expect(load?.binds).toEqual([{ source: bind.source, target: bind.target, readOnly: true }, attached]);
    expect(load?.mounts).toMatchObject([{ target: data, subpath: STAGING }]);
    expect(read).toEqual([content, content]);
    // The copies of the inline file go away with the commands.
    expect(load?.binds?.some(({ source }) => source !== bind.source && existsSync(source)) ?? true).toBe(
      false,
    );
  });

  test("attaches the directory that holds a file a command asks for, but none around the data", async () => {
    const bind = (target: string) =>
      ({
        type: "bind",
        source: `/host/app${target}`,
        target: PortablePath.make(target),
        readOnly: false,
        realization: "passthrough",
      }) as const;
    const file = "/etc/server/conf.d/server.cnf";
    const mounts = [file, "/var/lib/mysql/server.cnf"];
    const machine = makeMachine({
      mounts: [bind("/etc/server"), bind("/etc/server/conf"), bind("/var/lib")],
      upgrade: { ...contract, dump: { ...contract.dump, mounts }, load: { ...contract.load, mounts } },
    });
    await start(machine.command({ to: NEW }));
    const attached = [{ source: "/host/app/etc/server", target: "/etc/server", readOnly: true }];
    expect(machine.ran("dump")?.binds).toEqual(attached);
    expect(machine.ran("load")?.binds).toEqual(attached);
  });

  test("--no-snapshot moves it without a copy", async () => {
    const machine = makeMachine();
    const result = await start(machine.command({ to: NEW }), { noSnapshot: true });
    expect(machine.world.data).toEqual(moved);
    expect(machine.world.snapshots.size).toBe(0);
    expect(result.dataVersionChanges).toEqual([{ service: "web", from: OLD, to: NEW }]);
  });

  test("a start with nothing to move asks the runtime nothing more than one without a migration", async () => {
    const calls = async (upgrade?: "unsupported") => {
      const machine = makeMachine(upgrade === undefined ? {} : { upgrade });
      await start(machine.command({ to: OLD }));
      return { actions: machine.world.actions, pulls: machine.world.pulls, asked: machine.world.asked };
    };
    const migratable = await calls();
    expect(migratable).toEqual(await calls("unsupported"));
    expect(migratable.actions).toEqual(["apply web"]);
    expect(migratable.pulls).toEqual([`missing:mariadb:${OLD}`]);
  });
});

describe("what a finished move left out", () => {
  const note = "lando-data-migration-note";
  const warnings = (command: Command) =>
    command.events.flatMap((event) =>
      event._tag === "message.warn" && event.code === "LANDO_DATABASE_MIGRATION_NOTES" ? [event] : [],
    );
  const lead = `Lando left something out when it moved web from MariaDB ${OLD} to ${NEW}:`;

  test("is one warning that names each thing once, however the lines arrive", async () => {
    const machine = makeMachine();
    const command = machine.command({
      to: NEW,
      says: {
        dump: [
          `starting\n${note} set`,
          `ting old_mode\nserver said\nsomething else\n${note} unknown x\n`,
          // Far more than Lando keeps of a command's output.
          "noise\n".repeat(10_000),
        ],
        load: [`${note} setting old_mode\r\n${note} files a.crt,`, "  b.crt"],
      },
    });
    await start(command);
    expect(warnings(command)).toMatchObject([
      {
        body: `${lead} The new version does not support the setting old_mode. These files were too large to move: a.crt, b.crt.`,
        remediation: `Check whether web still needs it. Restore point point-1 has the MariaDB ${OLD} data.`,
        context: { service: "web", from: OLD, to: NEW },
      },
    ]);
  });

  test("hides what the database container holds, even a value that the length limit would cut", async () => {
    const machine = makeMachine();
    const detail = `${"x".repeat(295)}${HELD_SECRET}`;
    const command = machine.command({ to: NEW, says: { load: [`${note} setting ${detail} tail\n`] } });
    await start(command, { noSnapshot: true });
    const [warning] = warnings(command);
    expect(warning?.body).toStartWith(`${lead} The new version does not support the setting xxx`);
    expect(warning?.body).not.toContain("suppl");
    expect(warning?.body).not.toContain("tail");
    expect(warning?.remediation).toBe(
      `Check whether web still needs it, and set it again for MariaDB ${NEW}.`,
    );
  });

  test("keeps a limited number of notes", async () => {
    const machine = makeMachine();
    const said = Array.from({ length: 200 }, (_, index) => `${note} setting s${index}\n`);
    const command = machine.command({ to: NEW, says: { load: said } });
    await start(command);
    expect(warnings(command)[0]?.body.match(/does not support/gu)).toHaveLength(50);
  });

  test("is not reported for a move that failed", async () => {
    const machine = makeMachine();
    const command = machine.command({
      to: NEW,
      at: "commit",
      says: { dump: [`${note} setting old_mode\n`] },
    });
    await fail(command);
    expect(warnings(command)).toEqual([]);
  });

  test("is reported when only the new server's start failed", async () => {
    const machine = makeMachine();
    const command = machine.command({ to: NEW, at: "apply", says: { dump: [`${note} setting old_mode\n`] } });
    await fail(command);
    expect(warnings(command)).toHaveLength(1);
  });
});

describe("other ways to start the database", () => {
  test("resetting the storage of a service that depends on it moves it too", async () => {
    const machine = makeMachine({ withOther: true });
    const command = machine.command({ to: NEW });
    const result = await Effect.runPromise(
      resetAppStorage({ services: [other], scope: { kind: "service" } }, command.target).pipe(
        Effect.provide(command.layer),
      ),
    );
    expect(machine.world.data).toEqual(moved);
    expect(machine.world.container).toMatchObject(running(NEW));
    expect(machine.world.actions).toContain("remove other-data");
    expect(result.dataVersionChanges).toEqual([
      { service: "web", from: OLD, to: NEW, restorePoint: "point-1" },
    ]);
  });

  test.each(launchers)("%s moves it when the new image only arrives on a second try", async (name, run) => {
    const machine = makeMachine();
    const command = machine.command({ to: NEW, lateImage: name === "rebuild" ? 2 : 1 });
    const result = await Effect.runPromise(run({}, command.target).pipe(Effect.provide(command.layer)));
    expect(machine.world.data).toEqual(moved);
    expect(result.dataVersionChanges).toEqual([
      { service: "web", from: OLD, to: NEW, restorePoint: "point-1" },
    ]);
  });

  test("a service that starts before it does not record the new version for it", async () => {
    const machine = makeMachine({ withOther: "applied-first" });
    const command = machine.command({ to: NEW, lateImage: 1, at: "other-applied" });
    const exit = await Effect.runPromiseExit(
      restartApp({}, command.target).pipe(Effect.provide(command.layer)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(machine.world.actions).toContain(`apply ${other}`);
    expect(machine.world.data).toEqual(kept);
    await expectRecovery(machine);
  });

  test("an interrupted accelerated start resumes without moving the data twice", async () => {
    const machine = makeMachine({ accelerated: true });
    await fail(machine.command({ to: NEW, at: "apply" }));
    expect(machine.world.data).toEqual(moved);
    machine.world.actions.length = 0;
    await expectRecovery(machine);
    expect(machine.world.actions).not.toContain("dump");
  });

  test("an accelerated start that failed while copying resumes and moves the data", async () => {
    const machine = makeMachine({ accelerated: true });
    await fail(machine.command({ to: NEW, at: "load" }));
    expect(machine.world.data).toEqual(kept);
    await expectRecovery(machine);
  });
});

describe("a database image the app builds itself", () => {
  test.each(launchers)("%s moves the data once the new image is built", async (_name, run) => {
    const machine = makeMachine({ built: true });
    const command = machine.command({ to: NEW });
    const result = await Effect.runPromise(run({}, command.target).pipe(Effect.provide(command.layer)));
    expect(machine.world.data).toEqual(moved);
    expect([...machine.world.snapshots.values()]).toEqual([kept]);
    expect(result.dataVersionChanges).toEqual([
      { service: "web", from: OLD, to: NEW, restorePoint: "point-1" },
    ]);
    expect(machine.ran("load")?.image).toBe(`lando-build/web:${NEW}`);
    expect(command.infos()).toContain(
      `Restore point point-1 is available for web. To go back to MariaDB ${OLD}, select MariaDB ${OLD} in the Dockerfile of web, then run \`lando start\`.`,
    );
    await expectWarm(machine);
  });

  /** An unchanged build costs one look at its local image, and nothing touches the data. */
  const expectWarm = async (machine: Machine) => {
    machine.world.pulls.length = 0;
    machine.world.actions.length = 0;
    await start(machine.command({ to: NEW }));
    expect(machine.world.pulls).toEqual([`never:lando-build/web:${NEW}`]);
    expect(machine.world.actions).toEqual(["apply web"]);
  };

  test("an unchanged image still reads a volume that it did not run on", async () => {
    const machine = makeMachine({ built: true, ran: NEW, data: kept, container: "absent" });
    editApplied(machine, ({ mounts }) => ({
      mounts: mounts.map((mount) => (mount.type === "volume" ? { ...mount, store: "previous-data" } : mount)),
    }));
    await start(machine.command({ to: NEW }));
    expect(machine.world.data).toEqual(moved);
    expect([...machine.world.snapshots.values()]).toEqual([kept]);
  });

  test("an image rebuilt under the same name, which never ran, still moves the data", async () => {
    const machine = makeMachine({ built: true });
    editApplied(machine, () => ({
      artifact: { kind: "ref", ref: `lando-build/web:${NEW}`, origin: "build" },
    }));
    await start(machine.command({ to: NEW }));
    expect(machine.world.data).toEqual(moved);
    expect([...machine.world.snapshots.values()]).toEqual([kept]);
  });

  test("an older image is refused while the database still runs, and its restore point is offered", async () => {
    const machine = makeMachine({ built: true });
    await start(machine.command({ to: NEW }));
    const { error } = await fail(machine.command({ to: OLD }));
    expect(error).toMatchObject({ _tag: "ServiceDataVersionError", restorePoint: { id: "point-1" } });
    expect(text(error)).toContain("run `lando start --restore-point point-1`");
    expect(text(error)).toContain(`select MariaDB ${NEW} in the Dockerfile of web, then run \`lando start\``);
    expect(machine.world.container).toMatchObject(running(NEW));
    expect(machine.world.data).toEqual(moved);
  });

  test("a refusal without a restore point says how to correct the version of the image", async () => {
    const machine = makeMachine({ built: true, data: moved, ran: NEW });
    const { error } = await fail(machine.command({ to: OLD }));
    expect(error).toMatchObject({ _tag: "ServiceDataVersionError" });
    expect(text(error)).toContain("set `ENV MARIADB_VERSION` to that version in it");
    expect(machine.world.data).toEqual(moved);
  });
});

describe("the old server's image", () => {
  test.each([
    ["the image of the container", {}, [], imageIdOf(OLD)],
    ["the recorded reference", { container: "absent" }, ["sha256:"], `mariadb:${OLD}`],
    ["the official image", { container: "absent" }, ["sha256:", "mariadb:10"], `official/mariadb:${OLD}`],
  ] as const)("is %s when that is the first one available", async (_name, input, missing, image) => {
    const machine = makeMachine(input);
    await start(machine.command({ to: NEW, missing: [...missing] }));
    expect(machine.ran("dump")?.image).toBe(image);
    expect(machine.world.data).toEqual(moved);
  });

  test("fails with everything still running when there is none", async () => {
    const machine = makeMachine();
    const { error } = await fail(
      machine.command({ to: NEW, missing: ["sha256:", "mariadb:10", "official"] }),
    );
    expect(error).toMatchObject({
      _tag: "ServiceDataMigrationError",
      reason: "old-image-unavailable",
      dataState: "unchanged",
    });
    expect(text(error)).toContain(`mariadb:${OLD}, official/mariadb:${OLD}`);
    expect(machine.world.actions).toEqual([]);
    expect(machine.world.container).toMatchObject(running(OLD));
  });
});

describe("a move that fails before the data is replaced", () => {
  test.each([
    ["dump", "data-read-failed", "reading the MariaDB 10.11 data failed", "Fix the reported problem"],
    ["load", "data-write-failed", "loading the data into MariaDB 11.4 failed", "Fix the reported problem"],
    [
      "load-cut",
      "data-write-failed",
      "loading the data into MariaDB 11.4 failed before it finished",
      "retry",
    ],
    [
      "load-early-exit",
      "data-write-failed",
      "loading the data into MariaDB 11.4 failed before it finished",
      "retry",
    ],
    [
      "load-reason",
      "missing-extension",
      "the new image has no postgis extension.",
      "Use an image that has postgis, then retry.",
    ],
    ["commit", "replace-failed", "the copy could not be put in place", "Fix the fake runtime."],
    [
      "commit-record",
      "replace-failed",
      "the copy could not be put in place",
      "Check permissions and free space",
    ],
  ] as const)(
    "%s: keeps the data, resumes the old server and says why",
    async (at, reason, problem, advice) => {
      const machine = makeMachine();
      const { error, failureContext } = await fail(machine.command({ to: NEW, at }));

      expect(error).toMatchObject({
        _tag: "ServiceDataMigrationError",
        service: "web",
        reason,
        dataState: "unchanged",
        dataVersion: { from: OLD, to: NEW },
      });
      expect(text(error)).toContain(problem);
      expect(text(error)).toContain(advice);
      expect(text(error)).toContain("The data is unchanged.");
      expect(machine.world.data).toEqual(kept);
      expect(machine.world.container).toMatchObject({ id: "old", ...running(OLD) });
      // The untouched data makes the copy worthless, as it does for an in-place upgrade.
      expect(machine.world.snapshots.size).toBe(0);
      expect(failureContext).toMatchObject({ discardedRestorePointIds: ["point-1"] });
      expect(machine.world.actions.some((action) => action.startsWith("apply"))).toBe(false);
      await expectRecovery(machine);
    },
  );

  const REASON = "lando-data-migration-reason missing-extension postgis";
  const FULL = "could not extend file: No space left on device";
  test.each([
    [
      "dump-failed",
      "in its log, before a reason",
      { dump: [`${FULL}\n${"noise\n".repeat(5000)}${REASON}\n`] },
    ],
    ["dump-failed", "in the reason", { dump: [`${REASON} ${FULL}\n`] }],
    [
      "load-failed",
      "in its log, before a reason",
      { load: [`${FULL}\n${"noise\n".repeat(5000)}${REASON}\n`] },
    ],
    ["load-failed", "in the reason", { load: [`${REASON} ${FULL}\n`] }],
  ] as const)("%s: a full disk is what it reports, when the command says so %s", async (at, _where, says) => {
    const machine = makeMachine();
    const { error } = await fail(machine.command({ to: NEW, at, says }));
    expect(error).toMatchObject({ reason: "no-disk-space", dataState: "unchanged" });
    expect(text(error)).toContain("Free disk space where the container runtime keeps");
    expect(machine.world.container).toMatchObject(running(OLD));
  });

  test.each([
    [
      "before anything stops",
      (machine: Machine) => machine.world.pulls.includes(`missing:${dataHelperImage.ref}`),
    ],
    ["after the copy", (machine: Machine) => machine.world.actions.includes("snapshot")],
  ] as const)("a container that cannot be observed %s", async (_when, now) => {
    const machine = makeMachine();
    machine.world.containerUnobserved = () => now(machine);
    const { error } = await fail(machine.command({ to: NEW }));
    expect(error).toMatchObject({
      _tag: "ServiceDataMigrationError",
      reason: "container-unobserved",
      cause: { _tag: "ProviderUnavailableError" },
    });
    expect(text(error)).not.toContain("--no-snapshot");
    expect(machine.world.data).toEqual(kept);
    expect(machine.world.container).toMatchObject(running(OLD));
    await expectRecovery(machine);
  });

  test("a storage helper that cannot be downloaded is refused before anything stops", async () => {
    const machine = makeMachine();
    const { error } = await fail(machine.command({ to: NEW, missing: [dataHelperImage.ref] }));
    expect(error).toMatchObject({ reason: "helper-image-unavailable", dataState: "unchanged" });
    expect(machine.world.actions).toEqual([]);
    expect(machine.world.container).toMatchObject(running(OLD));
  });

  test.each([
    ["cannot be read", "not a record", "Check permissions and free space in Lando's data directory"],
    [
      "is from a newer Lando",
      JSON.stringify({ version: 99, data: [] }),
      "run the build that wrote it, or a newer Lando",
    ],
  ])("a move whose record %s does not begin", async (_name, bytes, advice) => {
    const machine = makeMachine();
    await Effect.runPromise(machine.killDuringDump);
    const record = [...machine.stateStore.snapshot().keys()].find((path) =>
      path.includes("database-migration"),
    );
    if (record === undefined) throw new Error("fixture requires the record");
    await Effect.runPromise(machine.stateStore.writeRaw(AbsolutePath.make(record), bytes));
    const { error } = await fail(machine.command({ to: NEW }));
    expect(error).toMatchObject({ reason: "migration-record-failed", dataState: "unchanged" });
    expect(text(error)).toContain(advice);
    expect(machine.world.actions).not.toContain("dump");
    expect(machine.world.container).toMatchObject(running(OLD));
  });

  test("a restore point that cannot be written is the one thing --no-snapshot gets past", async () => {
    const machine = makeMachine();
    const { error } = await fail(machine.command({ to: NEW, at: "restore-point" }));
    expect(error).toMatchObject({ _tag: "ServiceRestorePointError" });
    expect(text(error)).toContain("Could not save a restore point for web");
    expect(text(error)).toContain("pass `--no-snapshot` only if you have another backup.");
    expect(machine.world.container).toMatchObject(running(OLD));
    await start(machine.command({ to: NEW }), { noSnapshot: true });
    expect(machine.world.data).toEqual(moved);
  });

  // The secret straddles the limit, so cutting the text there would leave a part nothing recognizes.
  const TAIL = HELD_SECRET.slice(8);
  test.each([
    ["earlier lines", `token ${HELD_SECRET}\n${"n".repeat(16 * 1024 - TAIL.length - 7)}\nlast\n`],
    ["an unfinished line", `token ${HELD_SECRET}${"n".repeat(16 * 1024 - TAIL.length)}`],
  ])("a secret that the output limit cuts in %s is dropped with its line", async (_where, said) => {
    const machine = makeMachine();
    const { error } = await fail(machine.command({ to: NEW, at: "load-failed", says: { load: [said] } }));
    expect(error).toMatchObject({ reason: "data-write-failed" });
    expect(JSON.stringify(error)).not.toContain(TAIL);
  });

  test("hides what the database container holds from a failure too", async () => {
    const machine = makeMachine();
    const { error } = await fail(
      machine.command({
        to: NEW,
        at: "load-cut",
        says: { load: [`could not log in with ${HELD_SECRET}\n`] },
      }),
    );
    expect(text(error)).toContain("could not log in with");
    expect(JSON.stringify(taggedErrorJson(error))).not.toContain(HELD_SECRET);
  });

  test("a mounted file that cannot be read is refused before the data is read", async () => {
    const target = PortablePath.make("/etc/server.cnf");
    const machine = makeMachine({
      mounts: [
        {
          type: "bind",
          source: "/missing/server.cnf",
          target,
          readOnly: true,
          realization: "passthrough",
          fileMode: 0o444,
        },
      ],
      upgrade: { ...contract, dump: { ...contract.dump, mounts: [target] } },
    });
    const { error } = await fail(machine.command({ to: NEW }));
    expect(error).toMatchObject({ reason: "mounted-file-unavailable", dataState: "unchanged" });
    expect(machine.world.actions).not.toContain("dump");
    expect(machine.world.container).toMatchObject(running(OLD));
  });

  test("a restart that fails brings back the database it stopped", async () => {
    const machine = makeMachine();
    const command = machine.command({ to: NEW, at: "load" });
    const error = await Effect.runPromise(
      restartApp({}, command.target).pipe(Effect.provide(command.layer), Effect.flip),
    );
    expect(error).toMatchObject({ _tag: "ServiceDataMigrationError", dataState: "unchanged" });
    expect(machine.world.data).toEqual(kept);
    expect(machine.world.container).toMatchObject({ id: "old", ...running(OLD) });
    expect(machine.world.snapshots.size).toBe(0);
    await expectRecovery(machine);
  });

  test.each(["restore-point", "dump", "load", "commit"] as const)(
    "Ctrl-C at %s leaves the old server running on its data",
    async (at) => {
      const machine = makeMachine();
      await cancel(machine, at);
      expect(machine.world.data).toEqual(kept);
      expect(machine.world.container).toMatchObject({ id: "old", ...running(OLD) });
      expect(machine.world.snapshots.size).toBe(0);
      await expectRecovery(machine);
    },
  );

  test("too little disk space is refused before the copy starts", async () => {
    const machine = makeMachine();
    machine.world.free = 1024;
    const { error } = await fail(machine.command({ to: NEW }));
    expect(error).toMatchObject({ reason: "no-disk-space" });
    expect(text(error)).toContain("the data takes 2.0 MB, and only 1.0 MB of disk space is free");
    expect(machine.world.actions).not.toContain("dump");
    expect(machine.world.container).toMatchObject(running(OLD));
    machine.world.free = 1_000_000;
    await expectRecovery(machine);
  });

  test.each([false, true])(
    "data that does not say its version is never moved (no-snapshot=%s)",
    async (noSnapshot) => {
      const machine = makeMachine();
      machine.world.unreadable = true;
      const { error } = await fail(machine.command({ to: NEW }), { noSnapshot });
      expect(error).toMatchObject({ _tag: "ServiceDataMigrationError", reason: "data-version-unknown" });
      expect(text(error)).toContain("version of its data could not be verified");
      expect(text(error)).not.toContain("--no-snapshot");
      expect(machine.world.actions).not.toContain("dump");
      expect(machine.world.container).toMatchObject(running(OLD));
    },
  );

  test("a runtime that cannot mount the staging directory is refused before anything stops", async () => {
    const machine = makeMachine({ volumeSubpath: false });
    const { error } = await fail(machine.command({ to: NEW }));
    expect(error).toMatchObject({ reason: "staging-unsupported", dataState: "unchanged" });
    expect(text(error)).toContain("upgrade to Docker Engine 26 or newer");
    expect(machine.world.actions).toEqual([]);
    expect(machine.world.container).toMatchObject(running(OLD));
    expect(machine.world.data).toEqual(kept);
  });

  test("data below the root of its volume is refused before anything stops", async () => {
    const machine = makeMachine({ subpath: "db" });
    const { error } = await fail(machine.command({ to: NEW }));
    expect(error).toMatchObject({ reason: "volume-subpath" });
    expect(text(error)).toContain("`db` inside volume `version-test-data`");
    expect(machine.world.actions).toEqual([]);
    expect(machine.world.container).toMatchObject(running(OLD));
  });
});

describe("a move that is cut off once the data may have been replaced", () => {
  test.each([
    ["commit-unknown-old", "fail"],
    ["commit-unknown-new", "fail"],
    ["commit-unknown-old", "cancel"],
    ["commit-unknown-new", "cancel"],
  ] as const)("%s (%s): keeps the old server stopped and the restore point", async (at, how) => {
    const machine = makeMachine();
    if (how === "fail") {
      const command = machine.command({ to: NEW, at });
      const { error, failureContext } = await fail(command);
      expect(error).toMatchObject({
        _tag: "ServiceDataMigrationError",
        dataState: "unknown",
        restorePoint: "point-1",
      });
      expect(text(error)).toContain(
        "Run `lando start` to finish. Restore point point-1 has the MariaDB 10.11 data.",
      );
      expect(failureContext).toMatchObject({ restorePointIds: ["point-1"] });
    } else
      expect(await cancel(machine, at)).toContainEqual(
        expect.stringMatching(/Lando left web stopped .*Restore point point-1.*Run `lando start` to finish/u),
      );

    expect(machine.world.container).toMatchObject({ id: "old", status: "exited" });
    expect([...machine.world.snapshots.values()]).toEqual([kept]);
    expect(await unsettled(machine)).toBe(true);
    await expectRecovery(machine);
  });

  test.each(["apply", "replacement"] as const)(
    "%s: names the restore point, and the next start does not move the data again",
    async (at) => {
      const machine = makeMachine();
      const command = machine.command({ to: NEW, at });
      const { error, failureContext } = await fail(command);

      expect(taggedErrorJson(error)._tag).toBe("ProviderUnavailableError");
      expect(failureContext).toMatchObject({ restorePointIds: ["point-1"] });
      expect(command.infos()).toContainEqual(
        "web now has its data in MariaDB 11.4, so Lando did not start its MariaDB 10.11 container again. Restore point point-1 has the MariaDB 10.11 data. Fix the reported error, then run `lando start`.",
      );
      expect(machine.world.data).toEqual(moved);
      expect(machine.world.container?.status).toBe("exited");
      expect([...machine.world.snapshots.values()]).toEqual([kept]);
      machine.world.actions.length = 0;
      await expectRecovery(machine);
      expect(machine.world.actions).not.toContain("dump");
    },
  );

  test("Ctrl-C between the move and the new server keeps the restore point", async () => {
    const machine = makeMachine();
    const infos = await cancel(machine, "before-apply");
    expect(infos).toContainEqual(expect.stringContaining("web now has its data in MariaDB 11.4"));
    expect(machine.world.data).toEqual(moved);
    expect(machine.world.container).toMatchObject({ id: "old", status: "exited" });
    await expectRecovery(machine);
  });

  test("going back to the old version is refused like any downgrade", async () => {
    const machine = makeMachine();
    await fail(machine.command({ to: NEW, at: "apply" }));
    const { error } = await fail(machine.command({ to: OLD }));
    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      dataVersion: { direction: "downgrade", dataVersion: NEW, imageVersion: OLD },
      restorePoint: { id: "point-1" },
    });
    expect(machine.world.container?.status).toBe("exited");
  });

  test("a new server that never gets healthy keeps the data and the restore point", async () => {
    const machine = makeMachine();
    const command = machine.command({ to: NEW, at: "unhealthy" });
    await Effect.runPromise(startApp({}, command.target).pipe(Effect.provide(command.layer), Effect.exit));
    expect(machine.world.data).toEqual(moved);
    expect([...machine.world.snapshots.values()]).toEqual([kept]);
    expect(command.infos()).toContainEqual(expect.stringContaining("Restore point point-1"));
    await expectRecovery(machine);
  });
});

describe("a command that was killed while its helper had the volume open", () => {
  const killed = async () => {
    const machine = makeMachine({ container: "exited" });
    await Effect.runPromise(machine.killDuringDump);
    return machine;
  };

  test.each([OLD, NEW])("starting %s removes the helper first", async (to) => {
    const machine = await killed();
    machine.world.helpers.push({ name: "lando-helper", stale: true });
    await start(machine.command({ to }));
    expect(machine.world.actions[0]).toBe("reclaim helper");
    expect(machine.world.data.version).toBe(to);
    expect(machine.world.container).toMatchObject(running(to));
    expect(await unsettled(machine)).toBe(false);
  });

  test.each([
    [OLD, { _tag: "VolumeOperationError", details: { reason: "migration-helper-running" } }],
    [NEW, { _tag: "ServiceDataMigrationError", reason: "volume-in-use" }],
  ])("starting %s refuses while a helper is still in use", async (to, refusal) => {
    const machine = await killed();
    machine.world.helpers.push({ name: "lando-helper", stale: false });
    const { error } = await fail(machine.command({ to }));
    expect(text(error)).toContain("lando-helper");
    expect(error).toMatchObject(refusal);
    expect(machine.world.container?.status).toBe("exited");
    expect(machine.world.data).toEqual(kept);
  });
});

describe("data that db:restore --any-series put under an unchanged server", () => {
  const restored = async (input: Parameters<typeof makeMachine>[0]) => {
    const machine = makeMachine({ ran: NEW, ...input });
    await Effect.runPromise(machine.restore(kept));
    return machine;
  };

  test.each([
    ["moved", {}, true],
    ["moved, with an image the app builds", { built: true }, true],
    ["upgraded in place", { upgrade: "in-place" }, false],
    ["upgraded in place, without a container", { upgrade: "in-place", container: "absent" }, false],
  ] as const)("is %s, with a restore point and a notice", async (_name, input, dumps) => {
    const machine = await restored(input);
    const command = machine.command({ to: NEW });
    const result = await start(command);

    expect(machine.world.data).toEqual(moved);
    expect(machine.world.actions.includes("dump")).toBe(dumps);
    expect([...machine.world.snapshots.values()]).toEqual([kept]);
    expect(result.dataVersionChanges).toEqual([
      { service: "web", from: OLD, to: NEW, restorePoint: "point-1" },
    ]);
    expect(command.infos()).toContainEqual(`Moving web from MariaDB ${OLD} to ${NEW} on its existing data.`);
    expect(await unsettled(machine)).toBe(false);
  });

  test("is refused by a server that cannot open it", async () => {
    const machine = await restored({ upgrade: "unsupported" });
    const { error } = await fail(machine.command({ to: NEW }));
    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      dataVersion: { direction: "upgrade", dataVersion: OLD, imageVersion: NEW },
    });
    expect(await unsettled(machine)).toBe(true);
  });

  test("is not taken for the applied version when it does not say its own", async () => {
    const machine = await restored({ upgrade: "in-place" });
    machine.world.unreadable = true;
    const command = machine.command({ to: NEW });
    await start(command);
    expect(command.events).toContainEqual(
      expect.objectContaining({ _tag: "message.warn", body: expect.stringContaining("web") }),
    );
  });
});
