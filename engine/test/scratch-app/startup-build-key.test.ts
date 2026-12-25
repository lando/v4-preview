import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import * as DataMoverLive from "@lando/data-mover/service";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { AppPlanner, BuildOrchestrator, ScratchAppService } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { FOLDER_NAMED_PLAN_EXTENSION_KEY } from "../../src/planner/naming.ts";
import { rememberProjectExposure } from "../../src/project-approval/exposure.ts";
import { scratchPathsFor } from "../../src/scratch-app/identity.ts";
import * as Scratch from "../../src/scratch-app/service.ts";
import { buildStepFor } from "../../src/services/build-artifact-cache.ts";
import { plan, web } from "../operations/start-progress-topology-support.ts";
import { withStartupFixture } from "./startup-fixture.ts";

/** Plans `web` with a build secret read from the project's own `token` file. */
const planProject = (name: string, projectRoot: string, root: string) =>
  makeAppPlanFixture({
    ...plan,
    id: AppId.make(name),
    name,
    root: AbsolutePath.make(root),
    services: {
      [web.name]: makeServicePlanFixture({
        ...web,
        buildSecrets: [
          {
            name: "npm",
            id: "npm",
            uid: 0,
            gid: 0,
            mode: 0o444,
            source: { kind: "file", path: AbsolutePath.make(join(projectRoot, "token")), relativeTo: "app" },
          },
        ],
      }),
    },
  });

const buildKey = (app: ReturnType<typeof planProject>) =>
  buildStepFor(TestRuntimeProvider, app.services[web.name] ?? web, app).pipe(
    Effect.map((step) => step.buildKey),
    Effect.orDie,
  );

test.each([
  ["cwd", "source"],
  ["full", "source"],
  ["cwd", undefined],
  ["full", undefined],
] as const)(
  "a %s fork of an app named %s shares the image its source built with a project secret file",
  async (isolate, name) => {
    const built: string[] = [];
    const builder = Layer.succeed(
      BuildOrchestrator,
      BuildOrchestrator.of({
        build: (desired) =>
          buildKey(makeAppPlanFixture(desired)).pipe(
            Effect.map((key) => {
              built.push(key);
              return { plan: desired, artifacts: new Map() };
            }),
          ),
        buildApp: () => Effect.void,
      }),
    );
    const planner = Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: (landofile) => {
          const { context, document } = landofile;
          const id = document.name ?? "unnamed";
          const { root } = scratchPathsFor(makeLandoPaths().scratchDir, id);
          const planned = { ...planProject(id, context.appRoot, root), valueModel: 1 as const };
          rememberProjectExposure(planned, { landofile });
          return Effect.succeed(planned);
        },
      }),
    );
    await withStartupFixture(
      {},
      async ({ dependencies, sourceRoot }) => {
        if (name === undefined) await Bun.write(join(sourceRoot, ".lando.yml"), "runtime: 4\nservices: {}\n");
        const mover = DataMoverLive.layerWithPrivateFileAccess.pipe(Layer.provide(dependencies));
        const layer = Scratch.layer.pipe(Layer.provideMerge(Layer.mergeAll(dependencies, mover, builder)));
        await Bun.write(join(sourceRoot, "token"), "a token");
        await Effect.runPromise(
          Effect.flatMap(ScratchAppService, (scratch) =>
            scratch.acquire({ source: { kind: "fork" }, isolate, detached: true }),
          ).pipe(Effect.scoped, Effect.provide(layer)),
        );
        const source = await Effect.runPromise(
          buildKey({
            ...planProject(name ?? basename(sourceRoot), sourceRoot, sourceRoot),
            ...(name === undefined ? { extensions: { [FOLDER_NAMED_PLAN_EXTENSION_KEY]: true } } : {}),
          }),
        );
        expect(built).toEqual([source]);
      },
      { planner },
    );
  },
);
