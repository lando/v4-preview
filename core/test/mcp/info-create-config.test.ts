import { expect, test } from "bun:test";
import { libpodLifecycleDialect } from "@lando/container-runtime/dialect";
import { describeServiceCreate } from "@lando/container-runtime/service-create-description";
import { type McpDispatchDeps, dispatchTool } from "@lando/mcp/dispatch";
import type { CommandResultOutcome } from "@lando/sdk/command-result";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  type ServicePlan,
  ServicePlan as ServicePlanSchema,
} from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { AppPlanner, LandofileService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Layer, Schema } from "effect";
import { builtInCommandCatalog } from "../../src/cli/built-in-command-registry.ts";
import { mcpRegistryFromBuiltIns } from "../../src/cli/commands/meta/mcp.ts";
import { currentTestPlan, literalLandofile } from "../_support/value-contracts.ts";
import { emptyConfigServiceLayer } from "../cli/agent-env-test-config.ts";

const REGISTERED_SECRET = "cc-registered-value-4821";
const providerId = ProviderId.make("lando");

const web: ServicePlan = Schema.decodeUnknownSync(ServicePlanSchema)({
  name: "web",
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22" },
  command: ["node", "server.mjs", REGISTERED_SECRET],
  environment: {
    GREETING: "hello-literal-value",
    API_TOKEN: { _tag: "SecretRef", reference: "CC_TOKEN" },
  },
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata: { runtime: 4, resolvedAt: "2026-01-01T00:00:00Z", source: "test" },
  extensions: {},
});

const plan: AppPlan = {
  id: AppId.make("mcp-create-config"),
  name: "mcp-create-config",
  slug: "mcp-create-config",
  root: AbsolutePath.make("/tmp/mcp-create-config"),
  provider: providerId,
  services: { [web.name]: web },
  routes: [],
  stores: [],
  fileSync: [],
  metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
  extensions: {},
};

const provider = {
  ...TestRuntimeProvider,
  id: "lando",
  describeCreateConfig: (target: AppPlan, service: ServicePlan) =>
    describeServiceCreate(target, service, libpodLifecycleDialect),
  inspect: () =>
    Effect.succeed({
      app: plan.id,
      service: web.name,
      providerId,
      status: "exited" as const,
      publications: { status: "missing" as const },
    }),
};

const infoLayer = Layer.mergeAll(
  Layer.succeed(
    LandofileService,
    LandofileService.of({
      discover: Effect.succeed(literalLandofile({ name: plan.name, services: {} }, plan.root)),
    }),
  ),
  Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
  Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      capabilities: Effect.succeed(provider.capabilities),
      select: () => Effect.succeed(provider),
    }),
  ),
  emptyConfigServiceLayer,
);

const deps: McpDispatchDeps = {
  registry: new Map(
    mcpRegistryFromBuiltIns(
      Object.values(builtInCommandCatalog).filter(({ spec }) => spec.id === "app:info"),
    ).commandEntries.map((entry) => [entry.spec.id, entry] as const),
  ),
  effective: new Set(["app:info"]),
  allowlistSource: "defaults",
  redactor: createRedactor("secrets", { values: [REGISTERED_SECRET] }),
  resultRedactor: (tokens) =>
    Effect.succeed(createRedactor("secrets", { values: [REGISTERED_SECRET, ...tokens] })),
  execute: (entry, runInput) =>
    entry.spec.run(runInput).pipe(
      Effect.provide(infoLayer),
      Effect.map((value) => ({ _tag: "success", value }) satisfies CommandResultOutcome),
      Effect.catch((error) =>
        Effect.succeed({ _tag: "failure", error, additionalErrors: [] } satisfies CommandResultOutcome),
      ),
    ) as Effect.Effect<CommandResultOutcome, never>,
  publish: () => Effect.void,
};

test("the app:info tool describes the create request when asked, without values or registered secrets", async () => {
  // Given a service whose command carries a registered secret and whose env holds a literal and a secret
  // When an MCP client calls app:info with the create-config flag
  const called = await Effect.runPromise(
    dispatchTool({ toolId: "app:info", input: { flags: { "create-config": true } } }, deps),
  );

  // Then the result carries the described request with the secret masked and no env values
  expect(called.ok).toBe(true);
  expect(called.envelope).toMatchObject({
    ok: true,
    result: {
      services: [
        {
          service: "web",
          createConfig: {
            status: "described",
            source: "desired",
            command: ["node", "server.mjs", expect.not.stringContaining(REGISTERED_SECRET)],
            environment: [
              { name: "GREETING", kind: "literal" },
              { name: "API_TOKEN", kind: "secret" },
            ],
          },
        },
      ],
    },
  });
  const text = JSON.stringify(called.envelope);
  expect(text).not.toContain(REGISTERED_SECRET);
  expect(text).not.toContain("hello-literal-value");
});

test("the app:info tool leaves create config out unless asked", async () => {
  const called = await Effect.runPromise(dispatchTool({ toolId: "app:info", input: { flags: {} } }, deps));

  expect(called.envelope).toMatchObject({ ok: true, result: { services: [{ service: "web" }] } });
  expect(JSON.stringify(called.envelope)).not.toContain("createConfig");
});
