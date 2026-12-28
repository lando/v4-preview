import { expect, test } from "bun:test";
import { sitesUnder } from "@lando/landofile/compiled-sites";
import { AppPlan, PortNumber, ServiceName } from "@lando/sdk/schema";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import { invocationToolingForPlan } from "../../src/planner/invocation-authority.ts";
import {
  materializeLandofileScopesForPlan,
  serviceCredsScopeForPlan,
} from "../../src/planner/landofile-scopes.ts";
import * as Registry from "../../src/plugins/registry.ts";
import * as Planner from "../../src/services/planner.ts";
import { resolveToolingTaskShape } from "../../src/tooling/step-runner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const root = process.cwd();
const cases = [
  {
    name: "literal",
    authored: "redis-password",
    password: "redis-password",
    connectionUrl: "redis://:redis-password@cache:6379",
  },
  {
    name: "SecretRef",
    authored: "${secret:REDIS_PASSWORD}",
    password: { _tag: "SecretRef", reference: "REDIS_PASSWORD" },
    connectionUrl: {
      _tag: "BoundText",
      parts: ["redis://:", { reference: "REDIS_PASSWORD", encoding: "uri-component" }, "@cache:6379"],
    },
  },
] as const;

const planRedis = (password: string | undefined, withConsumer = false) =>
  Effect.gen(function* () {
    const compiled = yield* compileTestLandofile(
      {
        name: "redis-creds",
        services: {
          ...(withConsumer
            ? {
                web: {
                  type: "lando",
                  image: "alpine:3",
                  home: false,
                  environment: { PASSWORD: "{{ services.cache.creds.password }}" },
                },
              }
            : {}),
          cache: { type: "redis", ...(password === undefined ? {} : { creds: { password } }) },
        },
      },
      root,
    );
    return yield* planWithCapabilities(compiled, TestRuntimeProvider.capabilities);
  }).pipe(
    Effect.provide(Planner.layer.pipe(Layer.provide(pathsServiceLayer()))),
    Effect.provide(Registry.layer),
  );

test.each([...cases])(
  "publishes $name Redis credentials before a dependent service resolves",
  async ({ authored, password, connectionUrl }) => {
    // Given / When
    const plan = await Effect.runPromise(planRedis(authored, true));
    // Then
    expect(plan.services[ServiceName.make("web")]?.environment.PASSWORD).toEqual(password);
    expect(plan.services[ServiceName.make("cache")]?.environment.REDISCLI_AUTH).toEqual(password);
    expect(effectiveToolingForPlan(plan)?.["redis-cli"]?.env?.REDISCLI_AUTH).toEqual(password);
    expect(serviceCredsScopeForPlan(plan).cache).toEqual({
      url: { _tag: "RouteText", parts: [{ service: "cache", encoding: "raw" }] },
      hostname: { _tag: "RouteText", parts: [{ service: "cache", member: "hostname", encoding: "raw" }] },
      origin: { _tag: "RouteText", parts: [{ service: "cache", member: "origin", encoding: "raw" }] },
      publicPort: { _tag: "RouteText", parts: [{ service: "cache", member: "publicPort", encoding: "raw" }] },
      scheme: { _tag: "RouteText", parts: [{ service: "cache", member: "scheme", encoding: "raw" }] },
      port: PortNumber.make(6379),
      creds: { user: "default", database: "0", password },
      connectionUrl,
    });
  },
);

test.each([...cases])(
  "retains $name Redis credentials through AppPlan JSON and invocation scopes",
  async ({ authored, password }) => {
    // Given
    const planned = await Effect.runPromise(planRedis(authored));
    const persisted = Schema.decodeUnknownSync(AppPlan)(
      JSON.parse(JSON.stringify(Schema.encodeSync(AppPlan)(planned))),
      { onExcessProperty: "error" },
    );
    const invocation = await Effect.runPromise(
      compileTestLandofile(
        {
          name: "redis-creds",
          tooling: {
            check: {
              cmd: "echo",
              env: { PASSWORD: "{{ event.use ? services.cache.creds.password : 'unused' }}" },
            },
          },
        },
        root,
      ),
    );
    // When
    const resolved = await Effect.runPromise(
      Effect.gen(function* () {
        const compiled = yield* materializeLandofileScopesForPlan(
          {
            landofile: invocation,
            appRoot: root,
            landofilePath: `${root}/.lando.yml`,
            globalConfig: undefined,
          },
          persisted,
        );
        const effective = yield* invocationToolingForPlan(compiled, persisted, "lndo.site");
        const task = effective.tooling.check;
        if (task === undefined) return yield* Effect.die("Missing check task");
        const resolved = yield* resolveToolingTaskShape(
          task,
          { event: { use: true } },
          sitesUnder(effective.sites, ["tooling", "check"]),
        );
        return resolved.task;
      }),
    );
    // Then
    expect(resolved.env?.PASSWORD).toEqual(password);
    expect(persisted.services[ServiceName.make("cache")]?.connection).toBeUndefined();
  },
);

test("publishes no credentials when Redis has no password", async () => {
  // Given / When
  const plan = await Effect.runPromise(planRedis(undefined));
  // Then
  expect(serviceCredsScopeForPlan(plan).cache).not.toHaveProperty("creds");
});

test("rejects a credential expression when Redis has no password", async () => {
  // Given / When
  const result = await Effect.runPromise(planRedis(undefined, true).pipe(Effect.result));
  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ConfigExpressionError" } });
});
