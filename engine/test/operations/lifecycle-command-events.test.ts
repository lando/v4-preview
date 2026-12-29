import { expect, test } from "bun:test";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import {
  AbsolutePath,
  AppLifecycleEventName,
  type AppPlan,
  type LandofileEvents,
  appIdentityKey,
} from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Effect, type Layer } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { LIFECYCLE_COMMAND_EVENTS } from "../../src/commands/event-command-policy.ts";
import { builtInEventCommands } from "../../src/composition.ts";
import { type ResolvedAppTarget, withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { activeEventNames } from "../../src/operations/event-invocation.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { stopApp } from "../../src/operations/stop.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";
import { desired, fixture, resetDb } from "./storage-reset-app-support.ts";

const root = AbsolutePath.make(makeProcessTestDir("lando-test-lifecycle-events-"));
// Teardown takes its steps from the Landofile at the app root, so one has to exist there.
await Bun.write(join(root, ".lando.yml"), "name: test-start\n");

const appWith = (base: AppPlan, events: LandofileEvents): AppPlan =>
  withProjectEvents(
    {
      ...base,
      root,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root), dataName: base.name },
    },
    events,
  );
const targetOf = (app: AppPlan): ResolvedAppTarget => ({
  plan: app,
  root: app.root,
  app: { kind: "user", id: app.id, root: app.root },
});

type HarnessServices = Layer.Success<ReturnType<typeof makeHarness>["layer"]>;
type Operation = (
  target: ResolvedAppTarget,
  selected: boolean,
) => Effect.Effect<unknown, { readonly _tag: string }, HarnessServices | PathsService>;

const services = (selected: boolean) => (selected ? { services: [web.name] } : {});
const operations: Readonly<Record<string, Operation>> = {
  "app:start": (target, selected) => startApp(services(selected), target),
  "app:stop": (target, selected) => stopApp(services(selected), target),
  "app:restart": (target, selected) => restartApp(services(selected), target),
  "app:rebuild": (target, selected) => rebuildApp(services(selected), target),
  "app:destroy": (target) => destroyApp({}, target),
  "app:storage:reset": (target) => resetAppStorage(resetDb, target),
};

/** Runs an operation on an app with a command step in each given event, and records the steps it reaches. */
const run = async (
  command: string,
  events: LandofileEvents,
  options: { readonly selected?: boolean; readonly absent?: boolean; readonly operation?: Operation } = {},
) => {
  const reached: string[] = [];
  const changes: string[] = [];
  const reset = command === "app:storage:reset";
  const app = appWith(reset ? desired : plan, events);
  const storage = reset ? fixture({ wanted: app }) : undefined;
  await storage?.seed();
  const harness = makeHarness({
    plannedApp: app,
    onApply: () => {
      changes.push("apply");
    },
    onDestroy: (_target, { containers }) => {
      changes.push(containers);
    },
    ...(options.absent === true
      ? { appliedPlans: [], appliedState: () => Effect.succeed({ kind: "absent" as const }) }
      : {}),
  });
  const operation = options.operation ?? operations[command];
  if (operation === undefined) throw new Error(`No operation runs ${command}.`);
  const result = await Effect.runPromise(
    operation(targetOf(app), options.selected === true).pipe(
      Effect.provideService(
        EventCommandExecutor,
        EventCommandExecutor.of({
          ...builtInEventCommands(),
          run: () =>
            Effect.map(activeEventNames, (names) => {
              reached.push(String(names.at(-1)));
              return { exitCode: 0, stdout: "", stderr: "" };
            }),
        }),
      ),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
      Effect.provide(storage?.layer ?? harness.layer),
      Effect.result,
    ),
  );
  return { result, reached, changes, events: harness.events };
};

const everyEvent = Object.fromEntries(
  AppLifecycleEventName.literals.map((event) => [event, [{ lando: "app:info" }]]),
);

test("every declared lifecycle command has an operation here", () => {
  expect(Object.keys(operations).sort()).toEqual([...LIFECYCLE_COMMAND_EVENTS.keys()].sort());
});

for (const [command, declared] of LIFECYCLE_COMMAND_EVENTS)
  for (const selected of [false, true])
    test(`${command}${selected ? " with --service" : ""} starts exactly the events it declares`, async () => {
      // Given a started app with a step in every lifecycle event
      const { result, reached } = await run(command, everyEvent, { selected });
      // Then
      expect(result._tag).toBe("Success");
      const { always, whileStarted } = declared(selected);
      expect(reached.toSorted()).toEqual([...always, ...whileStarted].sort());
    });

for (const [command, operation] of [
  ["app:stop", () => Effect.asVoid(stopApp())],
  ["app:destroy", () => Effect.asVoid(destroyApp())],
] as const)
  test(`${command} starts no event when the app is not started`, async () => {
    const { result, reached } = await run(command, everyEvent, {
      absent: true,
      operation: () => withResolvedCwd(root, operation()),
    });
    expect(result._tag).toBe("Success");
    expect(reached).toEqual([]);
  });

test("a command that would start its own event again is refused before it changes anything", async () => {
  // Given a step that would stop the app that is starting
  const { result, reached, changes } = await run("app:start", { "pre-start": [{ lando: "app:restart" }] });
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "LandofileEventLifecycleReentryError",
      event: "pre-start",
      command: "app:restart",
      chain: ["pre-start", "app:restart", "pre-start"],
    },
  });
  expect(reached).toEqual([]);
  expect(changes).toEqual([]);
});

test("a refused post-start step warns and leaves the started app alone", async () => {
  const { result, reached, changes, events } = await run("app:start", {
    "post-start": [{ lando: "app:rebuild", flags: { yes: true } }],
  });
  expect(result._tag).toBe("Success");
  expect(reached).toEqual([]);
  expect(changes).toEqual(["apply"]);
  expect(events.filter((event) => event._tag === "message.warn")).toMatchObject([
    { code: "LANDO_EVENT_STEP_FAILED", context: { error: "LandofileEventLifecycleReentryError" } },
  ]);
});

test("a destroy step with dry-run off still cannot re-enter teardown", async () => {
  const { result, reached, changes } = await run("app:destroy", {
    "pre-destroy": [{ lando: "app:destroy", flags: { "dry-run": false, yes: true } }],
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "LandofileEventLifecycleReentryError", event: "pre-destroy" },
  });
  expect(reached).toEqual([]);
  expect(changes).toEqual([]);
});

for (const [outer, event, command, flags] of [
  ["app:stop", "pre-stop", "app:destroy", { "dry-run": true }],
  ["app:destroy", "pre-destroy", "app:destroy", { "dry-run": true }],
  // `lando destroy` can already have removed the app here, so there may be no stop event to start.
  ["app:stop", "post-stop", "app:restart", {}],
  // A selected restart runs no start events.
  ["app:start", "post-start", "app:restart", { service: ["web"] }],
  ["app:rebuild", "pre-rebuild", "app:restart", {}],
] as const)
  test(`${command} ${JSON.stringify(flags)} in ${event} still runs`, async () => {
    const { result, reached } = await run(outer, { [event]: [{ lando: command, flags }] });
    expect(result._tag).toBe("Success");
    expect(reached).toEqual([event]);
  });
