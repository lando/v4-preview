import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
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
import { literalTestLandofile } from "../compiled-landofile.ts";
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
    readonly onStep?: (name: string, context: string, images: Map<string, string>) => void;
    readonly onHalt?: (images: Map<string, string>) => void;
    readonly pullFails?: boolean;
    /** The runtime gives images no digest, as Docker's older image store does for one built locally. */
    readonly digests?: false;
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
  const lookups: string[] = [];
  const ran: Record<string, string | undefined> = {};
  /** What the plan of the last apply says about the image of each service. */
  const digests: Record<string, string | undefined> = {};
  const reconciled: boolean[] = [];
  const imageOf = (ref: string) => {
    const id = `sha256:${sha256Hex(images.get(ref) ?? "")}`;
    return {
      ref,
      providerId: plan.provider,
      imageId: id,
      ...(options.digests === false ? {} : { digest: id }),
    };
  };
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
          return Effect.succeed(imageOf(ref));
        }),
      findArtifact: ({ ref }) =>
        Effect.sync(() => {
          lookups.push(ref);
          return images.has(ref) ? imageOf(ref) : undefined;
        }),
      buildArtifact: ({ ref = "", plan: requested, service }) =>
        Effect.suspend((): Effect.Effect<ProviderArtifactRef, ArtifactBuildError | ProviderInternalError> => {
          calls.push("build");
          if (options.buildEnds !== undefined) return options.buildEnds;
          const source = requested.services[service]?.artifact;
          if (source?.kind === "ref") {
            images.set(ref, `built on ${images.get(source.ref)}`);
            return Effect.succeed({ ref, providerId: plan.provider });
          }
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
    onApply: (applied, applyOptions) => {
      calls.push("apply");
      reconciled.push(applyOptions?.reconcile === true);
      for (const { name, artifact } of Object.values(applied.services)) {
        ran[name] = artifact?.kind === "ref" ? images.get(artifact.ref) : undefined;
        digests[name] = artifact?.kind === "ref" ? artifact.digest : undefined;
      }
    },
  });
  const run = async (operation: keyof typeof operations) => {
    const warnings = makeCommandWarnings({ failureNotices: true });
    const result = await Effect.runPromise(
      withIncompleteStartNotice(
        operations[operation](
          {},
          {
            plan: planned,
            root: planned.root,
            app: { kind: "user", id: planned.id, root: planned.root },
            landofile: literalTestLandofile({ name: planned.name }, planned.root),
          },
        ),
        { verb: operation },
      ).pipe(
        options.events === undefined || options.onStep === undefined
          ? (effect) => effect
          : Effect.provideService(
              ToolingEngine,
              recordingEngine([], undefined, (name) => options.onStep?.(name, context, images)),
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
  return { run, calls, pulls, lookups, ran, digests, reconciled, images, inputFile, events: harness.events };
};

const buildTrees = (events: ReturnType<typeof app>["events"]) =>
  byTag(events, "task.tree.start").filter(({ parentId }) => parentId.startsWith("build"));
const pulled = (service: ServicePlan) =>
  makeServicePlanFixture({
    ...service,
    artifact: { kind: "ref", ref: "example/web:1" },
    pullPolicy: "always",
  });

const base = "my-base";
const digestOf = (content: string) => `sha256:${sha256Hex(content)}`;
const onBase = (service: ServicePlan) =>
  makeServicePlanFixture({ ...service, artifact: { kind: "ref", ref: base } });
const withBuildStep = (service: ServicePlan) =>
  makeServicePlanFixture({
    ...onBase(service),
    extensions: {
      ...service.extensions,
      "@lando/core/service-features": { buildSteps: [{ phase: "image", command: "true" }] },
    },
  });
const changeBase = (_name: string, _context: string, images: Map<string, string>) => {
  images.set(base, "from the step");
};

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
    expect(f.lookups.filter((ref) => ref === "example/web:1")).toHaveLength(1);
    expect(buildTrees(f.events)).toHaveLength(1);
    expect(byTag(f.events, "post-build")).toHaveLength(2);
    expect(f.ran).toEqual({ web: "same", other: "pulled" });
  });

  describe.each(["pre-stop", "post-stop", "pre-start"] as const)("whose %s step changed", (event) => {
    test("a local image runs the new one", async () => {
      const f = app({
        services: (built) => [onBase(built)],
        events: { [event]: ["change"] },
        onStep: changeBase,
      });
      const { error } = await f.run(operation);

      expect(error).toBeUndefined();
      expect(f.digests).toEqual({ web: digestOf("from the step") });
      expect(f.pulls).toHaveLength(1);
    });

    test("the image that build steps start from builds on the new one", async () => {
      const f = app({
        services: (built) => [withBuildStep(built)],
        events: { [event]: ["change"] },
        onStep: changeBase,
      });
      const { error } = await f.run(operation);

      expect(error).toBeUndefined();
      expect(f.calls).toEqual(["build", "stop", "build", "apply"]);
      expect(f.ran).toEqual({ web: "built on from the step" });
      expect(f.pulls.filter(({ ref }) => ref === base)).toHaveLength(1);
    });
  });

  test("replaces the container when nothing in its plan shows that the image changed", async () => {
    const f = app({
      services: (built) => [onBase(built)],
      events: { "post-stop": ["change"] },
      onStep: changeBase,
      digests: false,
    });
    const { error } = await f.run(operation);

    expect(error).toBeUndefined();
    expect(f.reconciled).toEqual([true]);
  });

  test("does not look again at an image named by its digest", async () => {
    const f = app({
      services: (built) => [
        makeServicePlanFixture({
          ...built,
          artifact: { kind: "ref", ref: `example/web@sha256:${"a".repeat(64)}` },
        }),
      ],
      events: { "post-stop": ["change"] },
      onStep: changeBase,
    });
    const { error } = await f.run(operation);

    expect(error).toBeUndefined();
    expect(f.lookups).toEqual([]);
  });

  test("does not look at a source image again when no step ran", async () => {
    const f = app({ services: (built) => [onBase(built)] });
    const { error } = await f.run(operation);

    expect(error).toBeUndefined();
    expect(f.pulls).toHaveLength(1);
    expect(f.lookups).toEqual([]);
    expect(f.reconciled).toEqual([operation === "rebuild"]);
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

test("an ephemeral step builds on the image that an earlier step of its event changed", async () => {
  const f = app({
    services: (built) => [withBuildStep(built)],
    events: { "pre-start": [{ cmd: "true", ephemeral: true }, "change", { cmd: "true", ephemeral: true }] },
    onStep: changeBase,
  });
  const { error } = await f.run("start");

  expect(error).toBeUndefined();
  expect(f.calls).toEqual(["build", "step", "build", "step", "apply"]);
  expect(f.ran).toEqual({ web: "built on from the step" });
  expect(f.pulls.filter(({ ref }) => ref === base)).toHaveLength(1);
});

test("a restart that retired a renamed app does not say that nothing changed", async () => {
  const f = app({ applied: (planned) => [{ ...planned, id: AppId.make("earlier"), name: "earlier" }] });
  const { error, notices } = await f.run("restart");

  expect(error).toMatchObject({ _tag: "ArtifactBuildError" });
  expect(f.calls).toEqual(["remove", "build"]);
  expect(notices).toEqual([expect.not.stringContaining(unchanged)]);
});
