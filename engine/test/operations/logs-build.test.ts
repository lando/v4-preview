import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { ToolingExecError } from "@lando/sdk/errors";
import { AbsolutePath, LandofileShape, ServiceName } from "@lando/sdk/schema";
import {
  AppPlanner,
  LandofileService,
  PathsService,
  RuntimeProviderRegistry,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Cause, Effect, Layer, Option, Schema } from "effect";

import { buildLogsApp } from "../../src/operations/logs-build.ts";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
  useArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { BuildOwner, openAppBuildResults, recordBuildResult } from "../../src/services/build-results.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { currentTestPlan } from "../current-plan.ts";
import { planWith, providerId } from "../services/build-app-runner-test-support.ts";

const withTempRoots = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-logs-build-")));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const makeLayer = (plan: ReturnType<typeof planWith>, userDataRoot: string, state: StateStoreShape) =>
  Layer.mergeAll(
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.succeed(
          literalTestLandofile(
            Schema.decodeUnknownSync(LandofileShape)({ name: "logs-build", services: {} }),
            plan.root,
          ),
        ),
      }),
    ),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.die(new TypeError("build logs must not select a provider")),
      }),
    ),
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        env: {},
        platform: "linux",
        userDataRoot,
        userCacheRoot: join(userDataRoot, "cache"),
        userConfRoot: join(userDataRoot, "conf"),
        systemPluginRoot: join(userDataRoot, "plugins"),
      }),
    ),
    Layer.succeed(StateStore, state),
  );

const transcriptPath = (
  userDataRoot: string,
  owner: BuildOwner,
  phase: string,
  name: string,
  service = "web",
) => AbsolutePath.make(join(userDataRoot, "builds", "owners", owner.key, phase, service, `${name}.log`));

const seed = async (
  state: StateStoreShape,
  plan: ReturnType<typeof planWith>,
  inputs: ReadonlyArray<
    {
      readonly name: string;
      readonly body?: string;
      /** Defaults to `web`. */
      readonly service?: string;
    } & ({ readonly phase: "artifact" } | { readonly phase: "app"; readonly step: string })
  >,
  userDataRoot: string,
) => {
  const owner = BuildOwner.fromPlan(plan);
  const bucket = await Effect.runPromise(openAppBuildResults(state, owner));
  const artifacts = await Effect.runPromise(openArtifactBuildResults(state));
  for (const input of inputs) {
    const path = transcriptPath(userDataRoot, owner, input.phase, input.name, input.service);
    if (input.body !== undefined) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, input.body);
    }
    const common = {
      buildKey: input.name,
      service: ServiceName.make(input.service ?? "web"),
      outcome: "complete" as const,
      durationMs: 1,
      transcriptPath: path,
    };
    await Effect.runPromise(
      input.phase === "app"
        ? recordBuildResult(bucket, { ...common, phase: "app", step: input.step }).pipe(Effect.asVoid)
        : recordArtifactBuildResult(artifacts, {
            ...common,
            phase: "artifact",
            owner: owner.key,
            providerId: String(plan.provider),
            artifactRef: `image:${input.name}`,
          }).pipe(Effect.asVoid),
    );
  }
  return artifacts;
};

describe("buildLogsApp", () => {
  test("prints the latest recorded output for each current step in plan order", async () => {
    await withTempRoots(async (root) => {
      // Given image output, app-step output, a superseded attempt, and a step no longer planned.
      const plan = planWith({
        web: [
          { id: "install", phase: "app", command: { command: ["install"] } },
          { id: "migrate", phase: "app", command: { command: ["migrate"] } },
        ],
      });
      const state = makeTestStateStore();
      await seed(
        state.service,
        plan,
        [
          { name: "image", phase: "artifact", body: "image output\n" },
          { name: "old-install", phase: "app", step: "web:app:install", body: "old output\n" },
          { name: "install", phase: "app", step: "web:app:install", body: "install output\n" },
          { name: "removed", phase: "app", step: "web:app:removed", body: "removed output\n" },
        ],
        root,
      );

      // When
      const result = await Effect.runPromise(
        buildLogsApp().pipe(Effect.provide(makeLayer(plan, root, state.service))),
      );

      // Then only the latest attempt of a step still in the plan is printed.
      expect(result.lines).toEqual([
        { service: "web", stream: "stdout", line: "image output", source: "build" },
        {
          service: "web",
          stream: "stdout",
          line: "install output",
          source: "build:web:app:install",
        },
      ]);
    });
  });

  test("prints an advisory step's output, which a start keeps out of its progress, before the app steps", async () => {
    await withTempRoots(async (root) => {
      const plan = planWith({
        web: [
          { id: "install", phase: "app", command: { command: ["install"] } },
          {
            id: "trust",
            phase: "app",
            command: ["trust"],
            advisory: { code: "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED", message: "m", remediation: "r" },
          },
        ],
      });
      const state = makeTestStateStore();
      await seed(
        state.service,
        plan,
        [
          { name: "trust", phase: "app", step: "web:app:trust", body: "trust output\n" },
          { name: "install", phase: "app", step: "web:app:install", body: "install output\n" },
        ],
        root,
      );

      const result = await Effect.runPromise(
        buildLogsApp().pipe(Effect.provide(makeLayer(plan, root, state.service))),
      );

      expect(result.lines.map(({ line, source }) => [line, source])).toEqual([
        ["trust output", "build:web:app:trust"],
        ["install output", "build:web:app:install"],
      ]);
    });
  });

  test("reads only the requested tail from the selected service", async () => {
    await withTempRoots(async (root) => {
      const plan = planWith({
        web: [{ id: "install", phase: "app", command: { command: ["install"] } }],
      });
      const state = makeTestStateStore();
      await seed(
        state.service,
        plan,
        [{ name: "image", phase: "artifact", body: "one\ntwo\nthree\n" }],
        root,
      );

      // When
      const result = await Effect.runPromise(
        buildLogsApp({ services: [ServiceName.make("web")], tail: 1 }).pipe(
          Effect.provide(makeLayer(plan, root, state.service)),
        ),
      );

      // Then
      expect(result.lines).toEqual([{ service: "web", stream: "stdout", line: "three", source: "build" }]);
    });
  });

  test("prints only the selected services' output, in plan order", async () => {
    await withTempRoots(async (root) => {
      // Given three services that each recorded image output.
      const plan = planWith({ web: [], worker: [], database: [] });
      const state = makeTestStateStore();
      await seed(
        state.service,
        plan,
        ["web", "worker", "database"].map((service) => ({
          name: `${service}-image`,
          phase: "artifact" as const,
          service,
          body: `${service} image\n`,
        })),
        root,
      );

      // When two are selected out of plan order.
      const result = await Effect.runPromise(
        buildLogsApp({ services: [ServiceName.make("database"), ServiceName.make("web")] }).pipe(
          Effect.provide(makeLayer(plan, root, state.service)),
        ),
      );

      // Then the unselected service's output is left out.
      expect(result.lines).toEqual([
        { service: "web", stream: "stdout", line: "web image", source: "build" },
        { service: "database", stream: "stdout", line: "database image", source: "build" },
      ]);
    });
  });

  test("rejects an unknown --service the way logsApp does, without selecting a provider", async () => {
    await withTempRoots(async (root) => {
      const plan = planWith({
        web: [{ id: "install", phase: "app", command: { command: ["install"] } }],
      });
      const state = makeTestStateStore();

      // When
      const exit = await Effect.runPromiseExit(
        buildLogsApp({ services: [ServiceName.make("database")] }).pipe(
          Effect.provide(makeLayer(plan, root, state.service)),
        ),
      );

      // Then
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ToolingExecError);
      if (!(error instanceof ToolingExecError)) return;
      expect(error.message).toContain("database");
      expect(error.remediation).toBe(
        "Choose one of: web. If you just added database to the Landofile, run `lando start` first.",
      );
    });
  });

  test("returns an empty build result for an app that never built", async () => {
    await withTempRoots(async (root) => {
      const plan = planWith({});
      const state = makeTestStateStore();

      // When
      const result = await Effect.runPromise(
        buildLogsApp().pipe(Effect.provide(makeLayer(plan, root, state.service))),
      );

      // Then
      expect(result).toEqual({ app: plan.name, lines: [] });
    });
  });

  test("prints the key marked in use, not the last recorded one", async () => {
    await withTempRoots(async (root) => {
      // Given two keys where the older one is the key the app is running.
      const plan = planWith({ web: [] });
      const state = makeTestStateStore();
      const bucket = await seed(
        state.service,
        plan,
        [
          { name: "six", phase: "artifact", body: "version 6\n" },
          { name: "seven", phase: "artifact", body: "version 7\n" },
        ],
        root,
      );
      const entries = (await Effect.runPromise(bucket.get))?.results ?? [];
      const used = entries.find((entry) => entry.buildKey === "six");
      if (used === undefined) throw new TypeError("older key is missing");
      await Effect.runPromise(useArtifactBuildResult(bucket, used));

      // When
      const result = await Effect.runPromise(
        buildLogsApp().pipe(Effect.provide(makeLayer(plan, root, state.service))),
      );

      // Then the output that is actually in use is printed.
      expect(result.lines).toEqual([
        { service: "web", stream: "stdout", line: "version 6", source: "build" },
      ]);
    });
  });
});
