import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  GlobalConfig,
  ProviderId,
  RouteHostname,
  type RoutePlan,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { DateTime, Effect, Layer, Schema } from "effect";
import { ROUTE_HOSTNAME_ENV_EXTENSION_KEY } from "../../src/planner/route-hostname-env.ts";
import { applyScratchHostnames, suffixScratchHostname } from "../../src/scratch-app/hostnames.ts";

const id = "scratch-demo-123456";
const longestId = `scratch-${"a".repeat(25)}-123456`;
const VITE = "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS";
const WEB = ServiceName.make("web");
const metadata: ServicePlan["metadata"] = {
  resolvedAt: DateTime.makeUnsafe("2026-05-15T00:00:00Z"),
  source: "hostnames.test",
  runtime: 4,
};
const config = Schema.decodeUnknownSync(GlobalConfig)({ proxy: { defaultDomain: "lndo.site" } });
const configLayer = Layer.succeed(
  ConfigService,
  ConfigService.of({
    load: Effect.succeed(config),
    get: (key) => Effect.succeed(config[key]),
  }),
);

test.each([id, longestId])("suffixes every DNS label length without losing attribution (%s)", (scratchId) => {
  const rewritten = new Set<string>();
  for (let length = 1; length <= 63; length++) {
    const hostname = `${"a".repeat(length)}.lndo.site`;
    const result = suffixScratchHostname(hostname, scratchId, "lndo.site");
    if (result === undefined) throw new TypeError(`Could not suffix ${hostname}`);
    expect(Schema.is(RouteHostname)(result)).toBe(true);
    expect(result).toEndWith(`--${scratchId}.lndo.site`);
    expect(suffixScratchHostname(result, scratchId, "lndo.site")).toBe(result);
    rewritten.add(result);
  }
  expect(rewritten.size).toBe(63);
});

test.each([
  ["admin.app.lndo.site", "lndo.site", `admin.app--${id}.lndo.site`],
  ["*.app.lndo.site", "lndo.site", `*.app--${id}.lndo.site`],
  [`app--${id}.lndo.site`, "lndo.site", `app--${id}.lndo.site`],
  [`web.${id}.lndo.site`, "lndo.site", `web.${id}.lndo.site`],
  ["admin.app.dev.example.test", "dev.example.test", `admin.app--${id}.dev.example.test`],
  [`web.${id}.dev.example.test`, "dev.example.test", `web.${id}.dev.example.test`],
] as const)("suffixes the app label of %s", (hostname, domain, expected) => {
  expect(suffixScratchHostname(hostname, id, domain)).toBe(expected);
});

test("budgets against the whole hostname, not just the label", () => {
  const domain = ["a".repeat(61), "b".repeat(61), "c".repeat(61), "d".repeat(13)].join(".");
  const hostname = `${"x".repeat(50)}.${domain}`;
  const result = suffixScratchHostname(hostname, longestId, domain);
  expect(Schema.is(RouteHostname)(result)).toBe(true);
  expect(result).toEndWith(`--${longestId}.${domain}`);
});

const scratchPlan = (service: ServicePlan): AppPlan => ({
  valueModel: 1,
  id: AppId.make(id),
  name: id,
  slug: id,
  root: AbsolutePath.make("/tmp/scratch-demo"),
  provider: ProviderId.make("lando"),
  services: { [WEB]: service },
  primaryService: WEB,
  routes: [
    {
      priority: 2,
      hostname: "web.demo.lndo.site",
      scheme: "http",
      service: WEB,
      backend: { service: WEB, protocol: "http", port: 3000 },
    },
  ] satisfies RoutePlan[],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
});

test("moves a planner-filled route hostname to the hostname the scratch app publishes", async () => {
  // Given
  const plan = scratchPlan({
    name: WEB,
    type: "node:22",
    provider: ProviderId.make("lando"),
    environment: { [VITE]: "web.demo.lndo.site", UNRELATED: "web.demo.lndo.site" },
    mounts: [],
    endpoints: [{ kind: "internal", port: 3000, protocol: "http", name: "web" }],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata,
    extensions: { [ROUTE_HOSTNAME_ENV_EXTENSION_KEY]: { keys: [VITE] } },
  });

  // When
  const rewritten = await Effect.runPromise(
    applyScratchHostnames(plan, { hostnames: [] }).pipe(Effect.provide(configLayer)),
  );

  // Then
  expect(rewritten.routes[0]?.hostname).toBe(`web.demo--${id}.lndo.site`);
  expect(rewritten.services[WEB]?.environment).toEqual({
    [VITE]: `web.demo--${id}.lndo.site`,
    UNRELATED: "web.demo.lndo.site",
  });
});
