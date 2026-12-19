import { expect, test } from "bun:test";
import { join } from "node:path";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { ConfigExpressionError, LandofileValidationError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { ConfigService, PluginRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { resolveLandofileForLint } from "../../src/planner/event-set.ts";
import { electPrimaryService } from "../../src/planner/primary-service.ts";
import { toolingDeclarationIssues } from "../../src/planner/tooling-declaration-issues.ts";
import * as Registry from "../../src/plugins/registry.ts";
import * as Config from "../../src/services/config.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

const web = ServiceName.make("web");
const app = ServiceName.make("app");
const other = ServiceName.make("other");

test.each([
  { services: [web, app], explicit: app, primary: app },
  { services: [app], explicit: undefined, primary: app },
  { services: [app, web], explicit: undefined, primary: web },
  { services: [app, other], explicit: undefined, primary: undefined },
] as const)("elects $primary over $services with explicit target $explicit", ({ primary, ...input }) => {
  expect(electPrimaryService(input)).toEqual({ status: "settled", primary });
});

test.each([undefined, other])("does not elect %s when the service inventory is incomplete", (explicit) => {
  expect(
    electPrimaryService({ services: [web], explicit, uncertainPaths: [["services", "unavailable"]] }),
  ).toEqual({ status: "unknown", primary: undefined });
});

test("does not guess a default launcher target when the authored primary is unavailable", async () => {
  const path = ["primary"];
  const resolved = await Effect.runPromise(
    Effect.gen(function* () {
      const landofile = yield* compileTestLandofile({
        name: "prim",
        services: { web: webConfig, other: { image: "alpine" } },
        tooling: {
          implicit: { cmd: [":test-launcher", "echo"] },
          explicit: { service: "web", cmd: [":test-launcher", "echo"] },
        },
      });
      return yield* resolveLandofileForLint({
        landofile,
        pluginRegistry: yield* PluginRegistry,
        configService: undefined,
        fileSystem: undefined,
        pathsService: undefined,
        placement: () => Effect.succeed(undefined),
        unavailableSites: [
          {
            path,
            failure: new ConfigExpressionError({
              path,
              filePath: ".lando.yml",
              expression: "{{ env.PRIMARY }}",
              message: "Variable PRIMARY is not set.",
              remediation: "Set PRIMARY.",
            }),
          },
        ],
      });
    }).pipe(Effect.provide(registry)),
  );
  if (resolved._tag === "ExpressionAborted") throw resolved.error;
  expect(toolingDeclarationIssues(resolved.resolution).map(({ reason, path }) => [reason, path])).toEqual([
    ["launcher-unavailable-target", ["tooling", "explicit", "cmd"]],
  ]);
});

const registry = Layer.mergeAll(Registry.layer, FileSystem.layer);
const providerCapabilities = TestRuntimeProvider.capabilities;
const webConfig = { image: "nginx:1.27" };
const appConfig = { image: "node:22" };
const hostEvents = Config.layerWith({
  host: { hostEvents: { "post-start": ["echo hi"] } },
  env: {},
  sources: { user: false, env: false },
});

test.each([
  { web: webConfig, app: appConfig },
  { app: appConfig, web: webConfig },
])("honors explicit app primary regardless of declaration order (#2957)", async (services) => {
  const plan = await Effect.runPromise(
    Effect.gen(function* () {
      const landofile = yield* compileTestLandofile({
        name: "prim",
        primary: "app",
        services,
        tooling: { hello: { cmd: "echo hi" } },
        events: { "post-start": [{ cmd: "echo hi", service: "app" }] },
      });
      return yield* planApp(
        { purpose: "create", landofile, providerCapabilities },
        Layer.mergeAll(registry, Layer.succeed(ConfigService, yield* ConfigService)),
      );
    }).pipe(Effect.provide(hostEvents)),
  );
  expect(plan.primaryService).toBe(app);
  expect(plan.events?.["post-start"]?.map(({ status }) => status)).toEqual(["deduped", "active"]);
});

test("elects a primary after whole-document materialization", async () => {
  const plan = await Effect.runPromise(
    Effect.flatMap(
      compileTestLandofile({
        name: "expression-primary",
        primary: "app{{ services.web.port }}",
        services: { web: { type: "php:8.3" }, app80: appConfig },
      }),
      (landofile) => planApp({ purpose: "create", landofile, providerCapabilities }, registry),
    ),
  );
  expect(plan.primaryService).toBe(ServiceName.make("app80"));
});

test("reports an unknown authored primary at the source of the effective selection", async () => {
  const root = "/srv/primary-unknown";
  const base = join(root, ".lando.base.yml");
  const file = join(root, ".lando.yml");
  const path = ["primary"];
  const result = await Effect.runPromise(
    Effect.flatMap(
      loadAuthoredDocuments(
        [
          { file: base, value: { services: { app: appConfig, web: webConfig }, primary: "app" } },
          { file, value: { name: "prim", primary: "wbe" } },
        ],
        { appRoot: root, file },
      ),
      (landofile) => planApp({ purpose: "create", landofile, providerCapabilities }, registry),
    ).pipe(Effect.result),
  );
  if (!Result.isFailure(result) || !(result.failure instanceof LandofileValidationError))
    throw new Error("Expected a Landofile validation failure");
  expect(result.failure.issues.find(({ reason }) => reason === "unknown-primary-service")).toMatchObject({
    rule: "landofile.service",
    path,
    source: { file, layer: "canonical", path },
    suggestion: 'Did you mean "web"? Set primary to one of: app, web.',
  });
});
