import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalConfig, LandofileShape, ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";

import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import {
  appPlannerCertsPaths,
  makeUntouchableResolver,
  planAppPlannerCerts,
} from "./app-planner-certs-harness.ts";

test("plans a generated leaf certificate with the documented SAN coverage without contacting the CA", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-certs-"));
  const appRoot = join(root, "app");
  const cacheRoot = join(root, "cache");

  try {
    await mkdir(appRoot, { recursive: true });
    const untouchable = makeUntouchableResolver();
    const appPlan = await planAppPlannerCerts({
      appRoot,
      cacheRoot,
      resolver: untouchable.resolver,
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "certs-app",
        runtime: 4,
        services: {
          web: {
            type: "node:22",
            tls: { cert: true },
            hostnames: ["web.internal.test"],
            routes: [{ hostname: "certs-app.lndo.site" }, { hostname: "alias.lndo.site" }],
          },
          edge: { type: "compose", image: "nginx:alpine", tls: { cert: true }, home: false },
        },
      }),
    });

    expect(untouchable.calls()).toBe(0);
    const leaf = serviceCertificatePaths(
      appPlannerCertsPaths({ appRoot, cacheRoot }).certsDir,
      routeOwnerFromPlan(appPlan).ownerKey,
      "web",
    );

    const web = appPlan.services[ServiceName.make("web")];
    expect(web?.certs).toEqual({
      cn: "web.certs-app.internal",
      sans: [
        "web",
        "web.certs-app.internal",
        "web.internal.test",
        "certs-app.lndo.site",
        "alias.lndo.site",
        "localhost",
        "127.0.0.1",
      ],
      caId: "mkcert",
    });
    expect(web?.extensions).not.toHaveProperty("@lando/core/certs");
    expect(web?.environment.LANDO_SERVICE_CERT).toBe("/etc/lando/certs/leaf/web.crt");
    expect(web?.environment.LANDO_SERVICE_KEY).toBe("/etc/lando/certs/leaf/web.key");
    expect(web?.mounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: leaf.certPath,
          target: "/etc/lando/certs/leaf/web.crt",
          readOnly: true,
          createHostPath: false,
        }),
        expect.objectContaining({
          source: leaf.keyPath,
          target: "/etc/lando/certs/leaf/web.key",
          readOnly: true,
          createHostPath: false,
        }),
      ]),
    );

    // l337-base services never compose lando.certs, so `tls: { cert: true }` there plans nothing.
    const edge = appPlan.services[ServiceName.make("edge")];
    expect(edge?.certs).toBeUndefined();
    expect(edge?.environment.LANDO_SERVICE_CERT).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("plans distinct leaf binds for services whose former file stems collided (#3075)", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-certs-collision-"));
  const appRoot = join(root, "app");
  const cacheRoot = join(root, "cache");

  try {
    await mkdir(appRoot, { recursive: true });
    const first = `${"a".repeat(48)}.7pcc8`;
    const second = `${"a".repeat(48)}.agu5u`;
    const appPlan = await planAppPlannerCerts({
      appRoot,
      cacheRoot,
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "certs-collision",
        runtime: 4,
        services: {
          [first]: { type: "node:22", tls: { cert: true } },
          [second]: { type: "node:22", tls: { cert: true } },
        },
      }),
    });

    const { certsDir } = appPlannerCertsPaths({ appRoot, cacheRoot });
    const ownerKey = routeOwnerFromPlan(appPlan).ownerKey;
    const firstLeaf = serviceCertificatePaths(certsDir, ownerKey, first);
    const secondLeaf = serviceCertificatePaths(certsDir, ownerKey, second);
    const leafSources = (name: string) =>
      (appPlan.services[ServiceName.make(name)]?.mounts ?? []).flatMap((mount) =>
        mount.type === "bind" && mount.target.startsWith("/etc/lando/certs/leaf/") ? [mount.source] : [],
      );

    expect(firstLeaf.certPath).not.toBe(secondLeaf.certPath);
    expect(firstLeaf.keyPath).not.toBe(secondLeaf.keyPath);
    expect(leafSources(first)).toEqual(expect.arrayContaining([firstLeaf.certPath, firstLeaf.keyPath]));
    expect(leafSources(second)).toEqual(expect.arrayContaining([secondLeaf.certPath, secondLeaf.keyPath]));
    expect(new Set([...leafSources(first), ...leafSources(second)]).size).toBe(4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("covers the generated default proxy hostname", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-certs-default-route-"));
  const appRoot = join(root, "app");
  const cacheRoot = join(root, "cache");

  try {
    await mkdir(appRoot, { recursive: true });
    const appPlan = await planAppPlannerCerts({
      appRoot,
      cacheRoot,
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "certs-default-route",
        runtime: 4,
        services: { web: { type: "node:22", tls: { cert: true } } },
      }),
    });

    expect(appPlan.services[ServiceName.make("web")]?.certs?.sans).toContain(
      "web.certs-default-route.lndo.site",
    );
    expect(appPlan.routes.map((route) => route.hostname)).toContain("web.certs-default-route.lndo.site");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["certs-configured-domain", "global"])(
  "uses router.defaultDomain for the default route and certificate SANs of %s",
  async (name) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "lando-planner-certs-domain-"));
    const appRoot = join(root, "app");
    try {
      await mkdir(appRoot, { recursive: true });
      // When
      const appPlan = await planAppPlannerCerts({
        appRoot,
        cacheRoot: join(root, "cache"),
        config: Schema.decodeUnknownSync(GlobalConfig)({ router: { defaultDomain: "lndo.test" } }),
        landofile: Schema.decodeUnknownSync(LandofileShape)({
          name,
          runtime: 4,
          services: { web: { type: "node:22", tls: { cert: true } } },
        }),
      });
      // Then
      const hostname = `web.${name}.lndo.test`;
      expect(appPlan.routes.map((route) => route.hostname)).toEqual([hostname]);
      expect(appPlan.services[ServiceName.make("web")]?.certs?.sans).toContain(hostname);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("plans a generated leaf certificate for default type: tomcat without authored certs", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-certs-tomcat-"));
  const appRoot = join(root, "app");
  const cacheRoot = join(root, "cache");

  try {
    await mkdir(appRoot, { recursive: true });
    const appPlan = await planAppPlannerCerts({
      appRoot,
      cacheRoot,
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "tomcat-certs",
        runtime: 4,
        services: { appserver: { type: "tomcat" } },
      }),
    });

    const appserver = appPlan.services[ServiceName.make("appserver")];
    expect(appserver?.certs?.caId).toBe("mkcert");
    expect(appserver?.environment.LANDO_SERVICE_CERT).toBe("/etc/lando/certs/leaf/appserver.crt");
    expect(appserver?.environment.LANDO_SERVICE_KEY).toBe("/etc/lando/certs/leaf/appserver.key");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("honors authored tls: { cert: false } on type: tomcat", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-certs-tomcat-off-"));
  const appRoot = join(root, "app");
  const cacheRoot = join(root, "cache");

  try {
    await mkdir(appRoot, { recursive: true });
    const appPlan = await planAppPlannerCerts({
      appRoot,
      cacheRoot,
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "tomcat-certs-off",
        runtime: 4,
        services: { appserver: { type: "tomcat", tls: { cert: false } } },
      }),
    });

    const appserver = appPlan.services[ServiceName.make("appserver")];
    expect(appserver?.certs).toBeUndefined();
    expect(appserver?.extensions["@lando/core/certs"]).toBe("none");
    expect(appserver?.environment.LANDO_SERVICE_CERT).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
