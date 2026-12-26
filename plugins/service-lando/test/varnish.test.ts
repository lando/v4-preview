import { describe, expect, test } from "bun:test";
import { ServiceTypeError } from "@lando/sdk/errors";
import { LandofileShape, ServiceName, VarnishServiceConfig } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { tcpProbe } from "../src/services/_tcp-probe.ts";

import {
  VARNISH_FEATURE_ID,
  VARNISH_VCL_TARGET,
  varnish6ServiceType,
  varnish7ServiceType,
  varnishServiceFeature,
  varnishServiceType,
} from "../src/services/varnish.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const metadata = {
  resolvedAt: "2026-08-19T00:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const featureOverrides = new Map([[VARNISH_FEATURE_ID, varnishServiceFeature]]);

const serviceConfig = (serviceDefinition: Record<string, unknown>) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { cache: serviceDefinition },
  });
  const service = landofile.services?.[ServiceName.make("cache")];
  if (service === undefined) throw new Error("cache service missing");
  return service;
};

const planVarnishService = async (serviceType: ServiceType, serviceDefinition: Record<string, unknown>) =>
  composeServicePlan({
    serviceType,
    service: serviceConfig(serviceDefinition),
    appRoot: "/srv/apps/myapp",
    appName: "myapp",
    serviceName: "cache",
    metadata,
    featureOverrides,
  });

const resolveVarnishService = (serviceType: ServiceType, serviceDefinition: Record<string, unknown>) =>
  Effect.runPromise(
    serviceType.resolve({
      name: "cache",
      service: serviceConfig(serviceDefinition),
      appRoot: "/srv/apps/myapp",
      appName: "myapp",
      metadata,
    }),
  );

const vclMount = (plan: Awaited<ReturnType<typeof planVarnishService>>) =>
  plan.mounts.find((mount) => String(mount.target) === VARNISH_VCL_TARGET);

describe("varnish ServiceType", () => {
  for (const [id, image, serviceType] of [
    ["varnish:6", "varnish:6", varnish6ServiceType],
    ["varnish:7", "varnish:7", varnish7ServiceType],
    ["varnish", "varnish:7", varnishServiceType],
  ] as const) {
    describe(id, () => {
      test("plans the catalog defaults in front of a named backend", async () => {
        const plan = await planVarnishService(serviceType, { type: id, backend: "appserver" });

        expect(serviceType.base).toBe("lando");
        expect(serviceType.schema).toBe(VarnishServiceConfig);
        expect(plan.type).toBe("varnish");
        expect(plan.artifact).toEqual({ kind: "ref", ref: image });
        expect(plan.endpoints).toEqual([
          { kind: "internal", port: 80, protocol: "http", name: "cache", primary: true },
        ]);
        expect(plan.user).toBe("root");
        expect(plan.environment).toMatchObject({
          VARNISH_BACKEND_HOST: "appserver",
          VARNISH_BACKEND_PORT: "80",
          VARNISH_VCL_FILE: "/tmp/lando-backend.vcl",
        });
        expect(plan.healthcheck).toEqual(tcpProbe(80, 5));
        expect(plan.entrypoint).toEqual(["/bin/sh", "-c"]);
        expect(plan.command?.[0]).toContain("lando-backend.vcl");
        expect(plan.command?.[0]).toContain("varnishd -F");
        expect(plan.command?.[0]).toContain("-j none");
        expect(plan.dependsOn).toEqual([
          { service: ServiceName.make("appserver"), condition: "service_healthy", required: true },
        ]);
      });

      test("resolves the backend and enables certs", async () => {
        const resolution = await resolveVarnishService(serviceType, { type: id, backend: "appserver" });

        expect(resolution.normalizedConfig.tls?.cert).toBe(true);
        expect(resolution.normalizedConfig.backend).toBe("appserver");
      });

      test("keeps an authored VCL override mount and skips generated VCL", async () => {
        const plan = await planVarnishService(serviceType, {
          type: id,
          backend: "appserver",
          mounts: [{ source: "./default.vcl", target: VARNISH_VCL_TARGET }],
        });

        expect(vclMount(plan)).toMatchObject({
          type: "bind",
          source: "/srv/apps/myapp/default.vcl",
          readOnly: false,
        });
        expect(plan.mounts).toHaveLength(1);
        expect(plan.environment?.VARNISH_VCL_FILE).toBeUndefined();
        expect(plan.entrypoint).toEqual(["/bin/sh", "-c"]);
        expect(plan.command?.[0]).toContain("/etc/varnish/default.vcl");
        expect(plan.command?.[0]).toContain("varnishd -F");
        expect(plan.command?.[0]).not.toContain("lando-backend.vcl");
      });

      test("fails closed when backend is missing", async () => {
        const result = await Effect.runPromise(
          serviceType
            .resolve({
              name: "cache",
              service: serviceConfig({ type: id }),
              appRoot: "/srv/apps/myapp",
              appName: "myapp",
              metadata,
            })
            .pipe(Effect.result),
        );

        expect(result._tag).toBe("Failure");
        if (result._tag !== "Failure") throw new Error("expected missing backend to fail");
        if (!(result.failure instanceof ServiceTypeError)) throw new Error("expected ServiceTypeError");
        expect(result.failure.issues).toEqual([
          {
            path: ["backend"],
            message: "A backend naming an app service to cache is required.",
            suggestion: "Add backend: pointing at an existing service in this Landofile.",
          },
        ]);
        expect(result.failure.message).toContain("cache");
      });
    });
  }

  test("runs VCL written in the Landofile", async () => {
    const plan = await planVarnishService(varnishServiceType, {
      type: "varnish",
      backend: "appserver",
      mounts: [{ type: "inline", target: VARNISH_VCL_TARGET, content: "vcl 4.1;" }],
    });

    expect(plan.environment?.VARNISH_VCL_FILE).toBeUndefined();
    expect(plan.command?.[0]).toContain(`-f ${VARNISH_VCL_TARGET}`);
  });

  test.each([
    ["a volumes file", { volumes: ["./custom.vcl:/etc/varnish/default.vcl:ro"] }, true],
    [
      "a long-form volumes file",
      { volumes: [{ type: "bind", source: "./custom.vcl", target: VARNISH_VCL_TARGET }] },
      true,
    ],
    ["a volumes file elsewhere", { volumes: ["./custom.vcl:/etc/varnish/other.vcl"] }, false],
    [
      "a volumes file that a tmpfs replaces",
      { volumes: ["./custom.vcl:/etc/varnish/default.vcl"], tmpfs: [`${VARNISH_VCL_TARGET}:size=1m`] },
      false,
    ],
    [
      "a volumes file that storage replaces",
      { volumes: ["./custom.vcl:/etc/varnish/default.vcl"], storage: [VARNISH_VCL_TARGET] },
      false,
    ],
  ] as const)("%s decides whether Varnish runs that VCL", async (_label, fields, runs) => {
    const plan = await planVarnishService(varnishServiceType, {
      type: "varnish",
      backend: "appserver",
      ...fields,
    });

    expect(plan.command?.[0]?.includes(`-f ${VARNISH_VCL_TARGET}`)).toBe(runs);
    expect(plan.environment?.VARNISH_VCL_FILE === undefined).toBe(runs);
    expect(vclMount(plan)?.type === "bind").toBe(runs);
  });

  test("resolves a short-form VCL override against the app root", async () => {
    const plan = await planVarnishService(varnishServiceType, {
      type: "varnish",
      backend: "appserver",
      mounts: ["./custom.vcl:/etc/varnish/default.vcl:ro"],
    });

    expect(vclMount(plan)).toMatchObject({
      type: "bind",
      source: "/srv/apps/myapp/custom.vcl",
      readOnly: true,
    });
    expect(plan.mounts).toHaveLength(1);
    expect(plan.environment?.VARNISH_VCL_FILE).toBeUndefined();
  });

  test("preserves a Windows drive-letter VCL override source", async () => {
    const plan = await planVarnishService(varnishServiceType, {
      type: "varnish",
      backend: "appserver",
      mounts: ["C:\\src\\default.vcl:/etc/varnish/default.vcl:ro"],
    });

    expect(vclMount(plan)).toMatchObject({
      type: "bind",
      source: "C:\\src\\default.vcl",
      readOnly: true,
    });
    expect(plan.mounts).toHaveLength(1);
  });

  test("preserves an authored user", async () => {
    const plan = await planVarnishService(varnishServiceType, {
      type: "varnish",
      backend: "appserver",
      user: "1000:1000",
    });

    expect(plan.user).toBe("1000:1000");
  });

  test("declares supported versions and artifacts", () => {
    expect(varnishServiceType.versions).toEqual(["6", "7"]);
    expect(varnishServiceType.artifacts).toEqual({
      "6": "varnish:6",
      "7": "varnish:7",
    });
  });
  test("rejects primary port colliding with the management interface under the Lando launcher", async () => {
    await expect(
      planVarnishService(varnishServiceType, { type: "varnish", backend: "appserver", port: 6082 }),
    ).rejects.toMatchObject({
      issues: [
        {
          path: ["port"],
          message: expect.stringContaining("management interface"),
          suggestion: "Set port: to another TCP port number.",
        },
      ],
    });
  });

  test("allows reclaiming 6082 when an authored launcher owns the process", async () => {
    const plan = await planVarnishService(varnishServiceType, {
      type: "varnish",
      backend: "appserver",
      port: 6082,
      command: ["varnishd", "-F", "-a", ":6082"],
    });
    expect(plan.endpoints).toContainEqual({
      kind: "internal",
      port: 6082,
      protocol: "http",
      name: "cache",
      primary: true,
    });
    expect(plan.command).toEqual(["varnishd", "-F", "-a", ":6082"]);
    expect(plan.listenerAuthority).toMatchObject({
      owner: "launcher",
      daemon: "Varnish",
      setting: "-a :6082",
      port: 6082,
    });
    expect(plan.healthcheck).toEqual(tcpProbe(6082, 5));
  });

  test("records launcher authority for authored entrypoints", async () => {
    const plan = await planVarnishService(varnishServiceType, {
      type: "varnish",
      backend: "appserver",
      port: 8080,
      entrypoint: ["/custom-entrypoint"],
    });
    expect(plan.entrypoint).toEqual(["/custom-entrypoint"]);
    expect(plan.listenerAuthority).toMatchObject({
      owner: "launcher",
      daemon: "Varnish",
      setting: "-a :8080",
      port: 8080,
    });
  });

  test("moves the Lando launcher HTTP listener with port:", async () => {
    const plan = await planVarnishService(varnishServiceType, {
      type: "varnish",
      backend: "appserver",
      port: 8080,
    });
    expect(plan.command?.[0]).toContain("-a :8080");
    expect(plan.healthcheck).toEqual(tcpProbe(8080, 5));
    expect(plan.endpoints).toContainEqual(expect.objectContaining({ port: 8080, primary: true }));
  });
});
