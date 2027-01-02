import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RedactionService } from "@lando/redaction/service";
import { BuildOrchestrator, ScratchAppService } from "@lando/sdk/services";
import { Effect, Layer, Stream } from "effect";
import * as Plugins from "../../src/plugins/registry.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import * as Planner from "../../src/services/planner.ts";
import * as Tooling from "../../src/services/tooling-engine.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import { pathsServiceLayer } from "../paths-service.ts";
import { withStartupFixture } from "./startup-fixture.ts";

const planner = Planner.layer.pipe(
  Layer.provide(
    Layer.mergeAll(Plugins.layerWith({ user: false, app: false }), FileSystem.layer, pathsServiceLayer()),
  ),
  Layer.orDie,
);

test.each(["original", "replacement"] as const)(
  "scratch checks the %s Podman store before preparing an ephemeral post-start image (#4426)",
  async (store) => {
    const effects: ("post-start" | "prepare-image" | `one-off:${string}`)[] = [];
    let replaceStorage: () => void;

    await withStartupFixture(
      {
        runEphemeralService: ({ app }) =>
          Stream.suspend(() => {
            effects.push(`one-off:${app}`);
            return Stream.make({ exitCode: 0 });
          }),
      },
      async (fixture) => {
        replaceStorage = fixture.replaceStorage;
        await writeFile(
          join(fixture.sourceRoot, ".lando.yml"),
          `name: source
provider: test
router: { enabled: false }
services:
  web: { type: compose, image: alpine:3.22, home: false, tls: { cert: false } }
events:
  post-start: [{ cmd: echo from-post-start, service: web, ephemeral: true }]
`,
        );
        const builder = Layer.succeed(BuildOrchestrator, {
          build: (plan) =>
            Effect.sync(() => {
              if (effects.includes("post-start")) effects.push("prepare-image");
              return { plan, artifacts: new Map() };
            }),
          buildApp: () => Effect.void,
        });
        const result = await Effect.runPromise(
          Effect.flatMap(ScratchAppService, (scratch) =>
            scratch.acquire({
              source: { kind: "fork" },
              isolate: "baked",
              detached: true,
              keepOnFailure: true,
            }),
          ).pipe(
            Effect.result,
            Effect.scoped,
            Effect.provide(fixture.layer.pipe(Layer.provideMerge(builder))),
            Effect.provide(RedactionService.layer),
            Effect.provide(Tooling.layer.pipe(Layer.provide(testEnvironmentResolverLayer))),
          ),
        );

        if (store === "original") {
          if (result._tag === "Failure") throw result.failure;
          expect(effects).toEqual(["post-start", "prepare-image", `one-off:${result.success.id}`]);
          return;
        }
        expect(effects).toEqual(["post-start"]);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "ScratchAppError",
            operation: "start",
            cause: { _tag: "LandofileEventStepFailedError", event: "post-start", service: "web" },
          },
        });
      },
      {
        planner,
        strictStorage: true,
        onEvent: ({ _tag }) => {
          if (_tag !== "post-start") return;
          effects.push("post-start");
          if (store === "replacement") replaceStorage();
        },
      },
    );
  },
  30_000,
);
