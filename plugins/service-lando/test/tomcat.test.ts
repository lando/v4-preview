import { describe, expect, test } from "bun:test";
import { composeService } from "@lando/engine/services/feature";
import {
  LandofileShape,
  ProviderId,
  ServiceName,
  type ServicePlan,
  TomcatServiceConfig,
} from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import { tcpProbe } from "../src/services/_tcp-probe.ts";
import { TOMCAT_CATALOG } from "../src/services/generated/tomcat-catalog.ts";
import {
  TOMCAT_FEATURE_ID,
  TOMCAT_ROOT_CONTEXT_PATH,
  TOMCAT_SERVER_XML_PATH,
  tomcat10ServiceType,
  tomcat11ServiceType,
  tomcat9ServiceType,
  tomcatServiceFeature,
  tomcatServiceType,
} from "../src/services/tomcat.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { buildStepsOf } from "./support/error-pages.ts";

const metadata = {
  resolvedAt: "2026-08-19T00:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const featureOverrides = new Map([[TOMCAT_FEATURE_ID, tomcatServiceFeature]]);
const serviceConfig = (serviceDefinition: Record<string, unknown>) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { appserver: serviceDefinition },
  });
  const service = landofile.services?.[ServiceName.make("appserver")];
  if (service === undefined) throw new Error("appserver service missing");
  return service;
};

const planTomcatService = async (serviceType: ServiceType, serviceDefinition: Record<string, unknown>) =>
  composeServicePlan({
    serviceType,
    service: serviceConfig(serviceDefinition),
    appRoot: "/srv/apps/myapp",
    appName: "myapp",
    serviceName: "appserver",
    metadata,
    featureOverrides,
  });

const inlineMountTargets = (plan: ServicePlan): ReadonlyArray<string> =>
  plan.mounts.filter((mount) => mount.type === "inline").map((mount) => mount.target);

const resolveTomcatService = (serviceType: ServiceType, serviceDefinition: Record<string, unknown>) =>
  Effect.runPromise(
    serviceType.resolve({
      name: "appserver",
      service: serviceConfig(serviceDefinition),
      appRoot: "/srv/apps/myapp",
      appName: "myapp",
      metadata,
    }),
  );

describe("tomcat ServiceType", () => {
  test.each([
    { webroot: 42, ownsImageConfig: true, major: "11" },
    { webroot: "/app", ownsImageConfig: "true", major: "11" },
    { webroot: "/app", ownsImageConfig: true, major: "11", unexpected: true },
  ])("rejects malformed feature config %j before applying it", async (config) => {
    // Given: feature config that violates the declared Tomcat schema.
    // When: it crosses the engine's composition boundary.
    const result = await Effect.runPromise(
      Effect.result(
        composeService({
          base: {
            name: ServiceName.make("appserver"),
            type: "tomcat",
            provider: ProviderId.make("lando"),
            primary: true,
            defaultFeatures: [],
          },
          baseKind: "lando",
          appSlug: "myapp",
          appRoot: "/srv/apps/myapp",
          normalizedConfig: {},
          features: [{ id: TOMCAT_FEATURE_ID, definition: tomcatServiceFeature, config }],
        }),
      ),
    );
    // Then: schema validation rejects it before the feature can configure the image.
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ServiceFeatureError",
        feature: TOMCAT_FEATURE_ID,
        message: expect.stringContaining("Invalid service feature config"),
      },
    });
  });

  for (const [id, image, serviceType] of [
    ["tomcat:9", TOMCAT_CATALOG["9"].image, tomcat9ServiceType],
    ["tomcat:10", TOMCAT_CATALOG["10"].image, tomcat10ServiceType],
    ["tomcat:11", TOMCAT_CATALOG["11"].image, tomcat11ServiceType],
    ["tomcat", TOMCAT_CATALOG["11"].image, tomcatServiceType],
  ] as const) {
    describe(id, () => {
      test("plans the catalog defaults", async () => {
        const plan = await planTomcatService(serviceType, { type: id });

        expect(serviceType.base).toBe("lando");
        expect(serviceType.schema).toBe(TomcatServiceConfig);
        expect(plan.type).toBe("tomcat");
        expect(plan.artifact).toEqual({ kind: "ref", ref: image });
        expect(plan.endpoints).toEqual([
          { kind: "internal", port: 8080, protocol: "http", name: "appserver", primary: true },
        ]);
        expect(String(serviceAppMount(plan)?.target)).toBe("/app");
        expect(
          plan.mounts
            .filter((mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"))
            .map((mount) => [mount.type, String(mount.target)]),
        ).toEqual([
          ["inline", TOMCAT_SERVER_XML_PATH],
          ["inline", TOMCAT_ROOT_CONTEXT_PATH],
        ]);
        expect(buildStepsOf(plan)).toEqual([]);
        expect(plan.environment.LANDO_APP_ROOT).toBe("/app");
        expect(plan.environment.LANDO_PROJECT_MOUNT).toBe("/app");
        expect(plan.environment.LANDO_WEBROOT).toBe("/app");
        expect(String(plan.workingDirectory)).toBe("/app");
        expect(plan.healthcheck).toEqual({
          kind: "command",
          command: tcpProbe(8080, 20).command,
          target: { port: 8080, transport: "tcp", names: [], primary: false },
          intervalSeconds: 10,
          timeoutSeconds: 5,
          retries: 5,
          startPeriodSeconds: 20,
        });
      });

      test("resolves the default webroot and enables certs", async () => {
        const resolution = await resolveTomcatService(serviceType, { type: id });

        expect(resolution.normalizedConfig.certs).toBe(true);
        expect(resolution.normalizedConfig.webroot).toBeUndefined();
      });

      test("preserves authored routes", async () => {
        const routes = [{ hostname: "java.example.test", scheme: "https", endpoint: 8080 }] as const;
        const resolution = await resolveTomcatService(serviceType, { type: id, routes });

        expect(resolution.normalizedConfig.routes).toEqual(routes);
      });

      test("preserves authored runtime overrides", async () => {
        const plan = await planTomcatService(serviceType, {
          type: id,
          image: "tomcat:custom",
          port: 8888,
          webroot: "/usr/local/tomcat/webapps/app",
          command: ["catalina.sh", "run"],
          user: "1000:1000",
        });

        expect(plan.artifact).toEqual({ kind: "ref", ref: "tomcat:custom" });
        expect(plan.endpoints).toEqual([
          { kind: "internal", port: 8888, protocol: "http", name: "appserver", primary: true },
        ]);
        expect(String(serviceAppMount(plan)?.target)).toBe("/app");
        expect(plan.command).toEqual(["catalina.sh", "run"]);
        expect(plan.user).toBe("1000:1000");
      });
    });
  }

  test("declares supported versions and artifacts", () => {
    expect(tomcatServiceType.versions).toEqual(["9", "10", "11"]);
    expect(tomcatServiceType.artifacts).toEqual({
      "9": TOMCAT_CATALOG["9"].image,
      "10": TOMCAT_CATALOG["10"].image,
      "11": TOMCAT_CATALOG["11"].image,
    });
  });

  test.each([{ image: "acme/tomcat:custom" }, { build: { context: "." } }])(
    "plans %j without an app mount or webroot",
    async (definition) => {
      // Given: a Tomcat service whose image configuration the author owns, with no app code mounted.
      // When: it is planned without a webroot.
      const plan = await planTomcatService(tomcatServiceType, {
        type: "tomcat",
        appMount: false,
        ...definition,
      });
      // Then: Lando neither exports a webroot nor writes Tomcat configuration.
      expect(plan.environment.LANDO_WEBROOT).toBeUndefined();
      expect(inlineMountTargets(plan)).toEqual([]);
      expect(buildStepsOf(plan).filter(({ id }) => id?.startsWith("service-lando.tomcat:") === true)).toEqual(
        [],
      );
    },
  );

  test.each([undefined, "public"])("rejects appMount false with webroot %s", async (webroot) => {
    // Given: a webroot requiring app code on a service that disables it.
    const definition = { type: "tomcat", appMount: false, ...(webroot === undefined ? {} : { webroot }) };
    // When / Then: planning rejects the contradictory settings with remediation.
    await expect(planTomcatService(tomcatServiceType, definition)).rejects.toMatchObject({
      issues: [
        {
          path: ["webroot"],
          message: `tomcat webroot "${webroot ?? "."}" is relative to the app mount, but appMount is false.`,
          suggestion: "Set webroot to an absolute container path, or remove appMount: false.",
        },
      ],
    });
  });

  test("rejects a relative webroot outside the app mount", async () => {
    // Given / When / Then: an escaping document root fails type resolution.
    await expect(
      resolveTomcatService(tomcatServiceType, { type: "tomcat", webroot: "../x" }),
    ).rejects.toThrow("tomcat webroot ../x leaves the app mount (/app).");
  });
});

import { serviceAppMount } from "@lando/sdk/schema";
