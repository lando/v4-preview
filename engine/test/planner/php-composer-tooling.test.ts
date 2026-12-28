import { expect, test } from "bun:test";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import * as Registry from "../../src/plugins/registry.ts";
import * as Planner from "../../src/services/planner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const composerTask = (document: Readonly<Record<string, unknown>>) =>
  Effect.runPromise(
    compileTestLandofile({ name: "php-composer", ...document }, process.cwd()).pipe(
      Effect.flatMap((compiled) => planWithCapabilities(compiled, TestRuntimeProvider.capabilities)),
      Effect.map((plan) => effectiveToolingForPlan(plan)?.composer),
      Effect.provide(Planner.layer.pipe(Layer.provide(pathsServiceLayer()))),
      Effect.provide(Registry.layer),
    ),
  );

const php = { type: "php:8.4" };

test("a PHP app has lando composer without declaring it", async () => {
  expect(await composerTask({ services: { appserver: php } })).toEqual({
    service: "appserver",
    cmd: ["/usr/local/bin/composer"],
    description: "Run Composer inside the appserver service.",
    wrapper: true,
    whenStopped: "park",
  });
});

test("an app whose PHP services have no Composer gets no task", async () => {
  expect(await composerTask({ services: { appserver: { ...php, composer: false } } })).toBeUndefined();
  expect(
    await composerTask({ services: { appserver: { ...php, image: "registry.example/php:custom" } } }),
  ).toBeUndefined();
});

test("an authored composer task replaces the contributed one", async () => {
  expect(
    await composerTask({
      services: { appserver: php },
      tooling: { composer: { service: "appserver", cmd: "composer --working-dir=/app/api" } },
    }),
  ).toEqual({ service: "appserver", cmd: "composer --working-dir=/app/api" });
});

test.each([
  ["the primary service", { primary: "web" }, "web"],
  ["the first name when the primary has no Composer", { primary: "cache" }, "api"],
])("two PHP services run composer in %s", async (_case, root, owner) => {
  const task = await composerTask({ ...root, services: { web: php, api: php, cache: { type: "redis" } } });
  expect(String(task?.service)).toBe(owner);
});

test("a derived worker does not take composer from its parent", async () => {
  // "a_worker" sorts first and is primary, so it would win if it contributed the task.
  const task = await composerTask({
    primary: "a_worker",
    services: { web: php, a_worker: { from: "web", command: ["php", "worker.php"] } },
  });
  expect(String(task?.service)).toBe("web");
});
