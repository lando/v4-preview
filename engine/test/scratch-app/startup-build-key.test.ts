import { expect, test } from "bun:test";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { AppPlanner, BuildOrchestrator, ScratchAppService } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { rememberProjectExposure } from "../../src/project-approval/exposure.ts";
import { scratchPathsFor } from "../../src/scratch-app/identity.ts";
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

test("a scratch fork shares the image its source app built with a project secret file", async () => {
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
        const name = document.name ?? "unnamed";
        const { root } = scratchPathsFor(makeLandoPaths().scratchDir, name);
        const planned = { ...planProject(name, context.appRoot, root), valueModel: 1 as const };
        rememberProjectExposure(planned, { landofile });
        return Effect.succeed(planned);
      },
    }),
  );
  await withStartupFixture(
    {},
    async ({ layer, sourceRoot }) => {
      await Bun.write(join(sourceRoot, "token"), "a token");
      await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (scratch) =>
          scratch.acquire({ source: { kind: "fork" }, isolate: "cwd", detached: true }),
        ).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provide(builder)))),
      );
      const source = await Effect.runPromise(buildKey(planProject("source", sourceRoot, sourceRoot)));
      expect(built).toEqual([source]);
    },
    { planner },
  );
});
