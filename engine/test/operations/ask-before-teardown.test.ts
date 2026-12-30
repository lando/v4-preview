import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileLayers } from "@lando/landofile/service";
import { AbsolutePath, type LandofileEventName, appIdentityKey } from "@lando/sdk/schema";
import { ShellRunner, StateStore, ToolingEngine } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";
import { destroyApp } from "../../src/operations/destroy.ts";
import { stopAppForTarget } from "../../src/operations/stop.ts";
import { compileEffectiveEvents, withEventsPlan } from "../../src/planner/effective-events.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import { itemsForDecision } from "../../src/project-approval/masking.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as HostToolingEngine from "../../src/services/host-tooling-engine.ts";
import * as ProcessRunner from "../../src/services/process-runner.ts";
import { planApp } from "../plan-app.ts";
import { itemPath } from "../project-approval/machine.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

let root: AbsolutePath;
beforeEach(async () => {
  root = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-ask-teardown-"))));
  await Bun.write(join(root, ".lando.yml"), `name: ${plan.name}\n`);
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** Runs `stop` or `destroy` on a running app that was never asked about. */
const run = async (
  operation: "stop" | "destroy",
  events: readonly LandofileEventName[],
  answer: boolean | "no terminal",
  state: "running" | "idle" = "running",
) => {
  const planned = withEventsPlan(
    { ...plan, root, identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) } },
    compileEffectiveEvents({
      landofile: {
        events: Object.fromEntries(
          events.map((event) => [event, [{ service: ":host", cmd: `echo ${event}` }]]),
        ),
      },
      hostEvents: undefined,
      services: plan.services,
    }),
  );
  /** Questions, host commands and changes to the app, in the order they happened. */
  const log: string[] = [];
  const unavailable = () => Effect.die("Unexpected shell entry point");
  const harness = makeHarness({
    plannedApp: planned,
    appliedPlans: [planned],
    providerOverrides: { getStatus: Effect.succeed({ state }) },
    onDestroy: () => log.push("changed the app"),
  });
  const approvals = projectApprovalLayer(undefined, ({ items }) =>
    answer === "no terminal"
      ? Effect.succeed(false)
      : Effect.map(itemsForDecision(items), (shown) => {
          log.push(`asked about ${shown.map(itemPath).join(", ")}`);
          return answer;
        }),
  ).pipe(Layer.provide(Layer.succeed(StateStore, makeTestStateStore().service)));
  const target = { plan: planned, root, app: { kind: "user" as const, id: planned.id, root } };
  const failed = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* operation === "stop" ? stopAppForTarget({}, target) : destroyApp({}, target);
    }).pipe(
      Effect.provideService(
        ShellRunner,
        ShellRunner.of({
          exec: (command) =>
            Effect.sync(() => {
              log.push(command);
              return { exitCode: 0, stdout: "", stderr: "" };
            }),
          run: unavailable,
          runScript: unavailable,
          interactive: unavailable,
        }),
      ),
      Effect.provide(
        HostToolingEngine.layer.pipe(Layer.provideMerge(Layer.merge(harness.layer, ProcessRunner.layer))),
      ),
      Effect.provide(approvals),
      Effect.provide(BunFileSystem.layer),
      Effect.match({
        onSuccess: ({ landofileEvents }) => landofileEvents?.status === "failed",
        onFailure: ({ _tag }) => _tag,
      }),
    ),
  );
  return { log, failed };
};

const fired = {
  stop: ["pre-init", "post-init", "pre-stop", "post-stop"],
  destroy: ["pre-init", "post-init", "pre-destroy", "pre-stop", "post-stop", "post-destroy"],
} as const;
const question = (events: readonly string[]) =>
  `asked about ${events.map((name) => `events.${name}.0`).join(", ")}`;

test.each(["stop", "destroy"] as const)(
  "%s asks one question about the steps it runs, before any of them",
  async (operation) => {
    const { log, failed } = await run(operation, [...fired[operation], "pre-start"], true);
    const events = fired[operation];
    const after = events.indexOf("post-stop");
    expect(failed).toBe(false);
    expect(log).toEqual([
      question(events),
      ...events.slice(0, after).map((name) => `echo ${name}`),
      "changed the app",
      ...events.slice(after).map((name) => `echo ${name}`),
    ]);
  },
);

test("an idle app's stop asks before its steps too", async () => {
  const { log, failed } = await run("stop", ["pre-stop", "post-stop"], true, "idle");
  expect({ log, failed }).toEqual({
    log: [question(["pre-stop", "post-stop"]), "echo pre-stop", "echo post-stop"],
    failed: false,
  });
});

for (const operation of ["stop", "destroy"] as const) {
  for (const answer of [false, "no terminal"] as const) {
    test(`${operation} changes nothing when a step before it is refused (${answer})`, async () => {
      const { log, failed } = await run(operation, ["pre-stop", "post-stop"], answer);
      expect(failed).toBe("HostApprovalRequiredError");
      expect(log).toEqual(answer === false ? [question(["pre-stop", "post-stop"])] : []);
    });

    test(`${operation} finishes when only a step after it is refused (${answer})`, async () => {
      const { log, failed } = await run(operation, ["post-stop"], answer);
      expect(failed).not.toBe(false);
      expect(log).toEqual([...(answer === false ? [question(["post-stop"])] : []), "changed the app"]);
    });
  }
}

/** Runs `operation` on a running app that nobody approved, with one container step before it. */
const withContainerStep = async (operation: "stop" | "destroy", step: object, services: object) => {
  await Bun.write(
    join(root, ".lando.yml"),
    Bun.YAML.stringify({ name: plan.name, services, events: { [`pre-${operation}`]: [step] } }, null, 2),
  );
  const real = await Effect.runPromise(
    loadLandofileLayers(root, join(root, ".lando.yml")).pipe(
      Effect.flatMap((landofile) =>
        planApp(
          { purpose: "create", landofile, providerCapabilities: TestRuntimeProvider.capabilities },
          Layer.merge(PluginRegistryLayer.layer, BunFileSystem.layer),
        ),
      ),
    ),
  );
  const { events, extensions, metadata } = real;
  const planned = {
    ...plan,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    events,
    extensions,
    metadata,
  };
  const log: string[] = [];
  const harness = makeHarness({
    plannedApp: planned,
    appliedPlans: [planned],
    providerOverrides: { getStatus: Effect.succeed({ state: "running" }) },
    onDestroy: () => log.push("changed the app"),
  });
  const target = { plan: planned, root, app: { kind: "user" as const, id: planned.id, root } };
  const failed = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* operation === "stop" ? stopAppForTarget({}, target) : destroyApp({}, target);
    }).pipe(
      Effect.provideService(ToolingEngine, {
        id: "test",
        run: ({ tool, service = "web" }) =>
          Effect.sync(() => {
            log.push("ran the step");
            return { tool, service, exitCode: 0, stdout: "", stderr: "" };
          }),
      }),
      Effect.provide(harness.layer),
      Effect.provide(
        projectApprovalLayer(undefined, () => Effect.succeed(false)).pipe(
          Layer.provide(Layer.succeed(StateStore, makeTestStateStore().service)),
        ),
      ),
      Effect.provide(BunFileSystem.layer),
      Effect.match({ onSuccess: () => false, onFailure: ({ _tag }) => _tag }),
    ),
  );
  return { log, failed };
};

describe.each(["stop", "destroy"] as const)("without an approval, %s", (operation) => {
  const region = "ASK_TEARDOWN_REGION";
  beforeEach(() => {
    process.env[region] = "north";
  });
  afterEach(() => {
    delete process.env[region];
  });
  const read = `{{ env.${region} }}`;
  const web = { type: "compose", image: "alpine" };

  test("runs a container step that uses nothing of the user's", async () => {
    expect(
      await withContainerStep(
        operation,
        { service: "web", cmd: "echo dump" },
        { web: { ...web, environment: { REGION: read } } },
      ),
    ).toEqual({ log: ["ran the step", "changed the app"], failed: false });
  });

  test.each([
    ["the variable", { cmd: `echo ${read}` }, { web }],
    [
      "a credential from a secret store",
      { cmd: "dump", env: { DB: "{{ services.db.creds.password }}" } },
      { web, db: { type: "postgres", creds: { password: "${secret:DB}" } } },
    ],
    [
      "the variable for a Lando command",
      { lando: "app:exec", args: { service: "web" }, raw: ["echo", read] },
      { web },
    ],
  ])("changes nothing when a container step reads %s", async (_what, step, services) => {
    expect(
      await withContainerStep(operation, "lando" in step ? step : { service: "web", ...step }, services),
    ).toEqual({
      log: [],
      failed: "HostApprovalRequiredError",
    });
  });
});
