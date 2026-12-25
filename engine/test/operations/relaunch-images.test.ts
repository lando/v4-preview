import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ArtifactBuildError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type LandofileEvents,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  type ArtifactPullSpec,
  type ExecChunk,
  type ProviderArtifactRef,
  ToolingEngine,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Result, Stream } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { withIncompleteStartNotice } from "../../src/operations/start-incomplete-notice.ts";
import * as BuildOrchestrator from "../../src/services/build-orchestrator.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as ProviderExec from "../../src/services/tooling-engine.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { recordingEngine } from "./event-recording-engine.ts";
import { byTag, harnessCapabilities, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const operations = { start: startApp, restart: restartApp, rebuild: rebuildApp };
const unchanged = "No app resources changed.";
const registryDown = new ProviderUnavailableError({
  providerId: "lando",
  operation: "pullArtifact",
  message: "Registry unreachable.",
  remediation: "Retry.",
});

/** An app whose `web` is built from a Dockerfile that copies `input.txt`, on an engine that keeps images. */
const app = (
  options: {
    readonly input?: string;
    readonly services?: (built: ServicePlan) => readonly ServicePlan[];
    readonly events?: LandofileEvents;
    /** Runs with the name of an event step, as that step. */
    readonly onStep?: (name: string, context: string) => void;
    readonly onHalt?: (images: Map<string, string>) => void;
    readonly pullFails?: boolean;
    /** What every build ends with, whatever its context holds. */
    readonly buildEnds?: Effect.Effect<never, ProviderInternalError>;
    readonly applied?: (planned: AppPlan) => readonly AppPlan[];
  } = {},
) => {
  const context = makeProcessTestDir("lando-relaunch-context-");
  const inputFile = join(context, "input.txt");
  if (options.input !== undefined) writeFileSync(inputFile, options.input);
  const built = makeServicePlanFixture({
    ...web,
    artifact: { kind: "build", context: AbsolutePath.make(context) },
  });
  const services = options.services?.(built) ?? [built];
  const base = makeAppPlanFixture({
    ...plan,
    services: Object.fromEntries(services.map((service) => [service.name, service])),
    primaryService: plan.primaryService,
  });
  const planned = options.events === undefined ? base : withAuthoredProjectEvents(base, options.events);
  /** What each image holds, by its name. */
  const images = new Map<string, string>();
  const calls: string[] = [];
  const pulls: ArtifactPullSpec[] = [];
  const ran: Record<string, string | undefined> = {};
  const harness = makeHarness({
    plannedApp: planned,
    ...(options.applied === undefined ? {} : { appliedPlans: options.applied(planned) }),
    providerOverrides: {
      capabilities: { ...harnessCapabilities, artifactPull: true, ephemeralServiceRun: true },
      pullArtifact: (spec) =>
        Effect.suspend(() => {
          pulls.push(spec);
          const { ref } = spec;
          if (options.pullFails === true || (spec.policy === "never" && !images.has(ref)))
            return Effect.fail(registryDown);
          if (!images.has(ref)) images.set(ref, "pulled");
          return Effect.succeed({ ref, providerId: plan.provider, digest: `sha256:${"a".repeat(64)}` });
        }),
      findArtifact: ({ ref }) =>
        Effect.sync(() => (images.has(ref) ? { ref, providerId: plan.provider } : undefined)),
      buildArtifact: ({ ref = "" }) =>
        Effect.suspend((): Effect.Effect<ProviderArtifactRef, ArtifactBuildError | ProviderInternalError> => {
          calls.push("build");
          if (options.buildEnds !== undefined) return options.buildEnds;
          if (!existsSync(inputFile))
            return Effect.fail(
              new ArtifactBuildError({
                providerId: "lando",
                operation: "buildArtifact",
                message: "COPY input.txt: not found",
                remediation: "Fix the Dockerfile.",
              }),
            );
          images.set(ref, readFileSync(inputFile, "utf8"));
          return Effect.succeed({ ref, providerId: plan.provider });
        }),
      runEphemeralService: () =>
        Stream.unwrap(
          Effect.sync(() => {
            calls.push("step");
            return Stream.make<ReadonlyArray<ExecChunk>>({ exitCode: 0 });
          }),
        ),
    },
    onDestroy: (_target, { containers }) => {
      calls.push(containers);
      options.onHalt?.(images);
    },
    onApply: (applied) => {
      calls.push("apply");
      for (const { name, artifact } of Object.values(applied.services))
        ran[name] = artifact?.kind === "ref" ? images.get(artifact.ref) : undefined;
    },
  });
  const run = async (operation: keyof typeof operations) => {
    const warnings = makeCommandWarnings({ failureNotices: true });
    const result = await Effect.runPromise(
      withIncompleteStartNotice(
        operations[operation](
          {},
          { plan: planned, root: planned.root, app: { kind: "user", id: planned.id, root: planned.root } },
        ),
        { verb: operation },
      ).pipe(
        options.events === undefined || options.onStep === undefined
          ? (effect) => effect
          : Effect.provideService(
              ToolingEngine,
              recordingEngine([], undefined, (name) => options.onStep?.(name, context)),
            ),
        Effect.provideService(CommandWarnings, warnings),
        Effect.provide(
          Layer.mergeAll(BuildOrchestrator.layer, ProviderExec.layer).pipe(Layer.provideMerge(harness.layer)),
        ),
        Effect.result,
      ),
    );
    return {
      error: Result.isFailure(result) ? result.failure : undefined,
      notices: await Effect.runPromise(warnings.failureNotices),
      infos: byTag(harness.events, "message.info").map(({ body }) => body),
    };
  };
  return { run, calls, pulls, ran, images, inputFile, events: harness.events };
};

const buildTrees = (events: ReturnType<typeof app>["events"]) =>
  byTag(events, "task.tree.start").filter(({ parentId }) => parentId.startsWith("build"));
const pulled = (service: ServicePlan) =>
  makeServicePlanFixture({
    ...service,
    artifact: { kind: "ref", ref: "example/web:1" },
    pullPolicy: "always",
  });

describe.each(["restart", "rebuild"] as const)("a whole-app %s", (operation) => {
  test("whose build fails leaves the app as it was", async () => {
    const other = (built: ServicePlan) =>
      makeServicePlanFixture({ ...built, name: ServiceName.make("other") });
    const f = app({ services: (built) => [built, other(built)] });
    const { error, notices } = await f.run(operation);

    expect(error).toMatchObject({ _tag: "ArtifactBuildError" });
    expect(f.calls.filter((call) => call !== "build")).toEqual([]);
    expect(notices).toEqual([expect.stringContaining(unchanged)]);
  });

  test("whose image cannot be pulled leaves the app as it was", async () => {
    const f = app({ services: (built) => [pulled(built)], pullFails: true });
    const { error, notices } = await f.run(operation);

    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "pullArtifact" });
    expect(f.calls).toEqual([]);
    expect(notices).toEqual([expect.stringContaining(unchanged)]);
  });

  test("runs an image built from what its pre-start step wrote", async () => {
    const f = app({
      input: "before",
      events: { "pre-start": ["write"] },
      onStep: (_name, context) => writeFileSync(join(context, "input.txt"), "from the step"),
    });
    const { error, infos } = await f.run(operation);

    expect(error).toBeUndefined();
    expect(f.calls).toEqual(["build", "stop", "build", "apply"]);
    expect(f.ran).toEqual({ web: "from the step" });
    expect(infos.filter((body) => body.includes("could not be built"))).toEqual([]);
  });

  test("builds after its steps when it cannot build before them", async () => {
    const f = app({
      events: { "post-stop": ["clean up"], "pre-start": ["write"] },
      onStep: (name, context) => {
        if (name === "write") writeFileSync(join(context, "input.txt"), "from the step");
      },
    });
    const { error, infos } = await f.run(operation);

    expect(error).toBeUndefined();
    expect(f.calls).toEqual(["build", "stop", "build", "apply"]);
    expect(f.ran).toEqual({ web: "from the step" });
    const said = infos.filter((body) => body.includes("could not be built"));
    expect(said).toEqual([expect.stringContaining("`post-stop` and `pre-start`")]);
    expect(said[0]).toContain(`\`pre-${operation}\``);
  });

  test.each([
    ["a defect", Effect.die(new TypeError("A defect."))],
    [
      "a failure to read build results",
      Effect.fail(
        new ProviderInternalError({
          providerId: "lando",
          operation: "buildResults",
          message: "Unreadable.",
          remediation: "Retry.",
        }),
      ),
    ],
  ])("stops nothing after %s, which its steps cannot change", async (_name, buildEnds) => {
    const f = app({ input: "same", events: { "pre-start": ["write"] }, onStep: () => {}, buildEnds });
    await f.run(operation).catch(() => {});

    expect(f.calls).toEqual(["build"]);
  });

  test("uses each image once when nothing changes", async () => {
    const f = app({
      input: "same",
      services: (built) => [
        makeServicePlanFixture({ ...built, pullPolicy: "build" }),
        makeServicePlanFixture({ ...pulled(built), name: ServiceName.make("other") }),
      ],
      events: { "pre-start": [{ cmd: "true", ephemeral: true }] },
    });
    const { error } = await f.run(operation);

    expect(error).toBeUndefined();
    expect(f.pulls.map(({ policy }) => policy)).toEqual(["always"]);
    expect(f.calls).toEqual(["build", "stop", "step", "apply"]);
    expect(buildTrees(f.events)).toHaveLength(1);
    expect(byTag(f.events, "post-build")).toHaveLength(2);
    expect(f.ran).toEqual({ web: "same", other: "pulled" });
  });

  test("builds again an image that vanished during the stop", async () => {
    const f = app({ input: "same", onHalt: (images) => images.clear() });
    const { error } = await f.run(operation);

    expect(error).toBeUndefined();
    expect(f.calls).toEqual(["build", "stop", "build", "apply"]);
    expect(f.ran).toEqual({ web: "same" });
  });
});

test("a start whose ephemeral step runs in the service pulls its image once", async () => {
  const f = app({
    services: (built) => [pulled(built)],
    events: { "pre-start": [{ cmd: "true", ephemeral: true }] },
  });
  const { error } = await f.run("start");

  expect(error).toBeUndefined();
  expect(f.pulls).toHaveLength(1);
  expect(f.calls).toEqual(["step", "apply"]);
});

test("a restart that retired a renamed app does not say that nothing changed", async () => {
  const f = app({ applied: (planned) => [{ ...planned, id: AppId.make("earlier"), name: "earlier" }] });
  const { error, notices } = await f.run("restart");

  expect(error).toMatchObject({ _tag: "ArtifactBuildError" });
  expect(f.calls).toEqual(["remove", "build"]);
  expect(notices).toEqual([expect.not.stringContaining(unchanged)]);
});
