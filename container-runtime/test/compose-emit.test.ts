import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FileIoError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { yamlRoundTripRecord } from "@lando/sdk/test";
import { DateTime, Effect, Layer, Stream } from "effect";

import { commonContainerLabels, containerHostConfigFragment } from "../src/plan.ts";
import { composePath, renderCompose } from "../src/podman/compose.ts";
import { networkPlan } from "./authored-network-fixture.ts";
import { emitCompose } from "./support/service-creation.ts";

test("emits member-only authored networks, bridge aliases, external names and owned drivers", () => {
  // Given / When
  const document: unknown = Bun.YAML.parse(
    renderCompose(networkPlan, { providerId: "docker", remediation: "Retry.", env: {} }),
  );
  // Then
  expect(document).toMatchObject({
    services: {
      web: {
        networks: {
          "lando-networks": { aliases: ["web", "frontend"] },
          lando_bridge_network: { aliases: ["web.networks.internal"] },
          "lando-networks_private": { aliases: ["web.networks.internal", "private-web"] },
          "sibling net": { aliases: ["web.networks.internal", "public-web"] },
        },
      },
      worker: {
        networks: {
          "lando-networks": { aliases: ["worker"] },
          lando_bridge_network: { aliases: ["worker.networks.internal"] },
        },
      },
    },
    networks: {
      "lando-networks_private": { driver: "macvlan" },
      "sibling net": { external: true, name: "sibling net" },
    },
  });
  expect(document).toHaveProperty("services.worker.networks", {
    "lando-networks": { aliases: ["worker"] },
    lando_bridge_network: { aliases: ["worker.networks.internal"] },
  });
});

const providerId = ProviderId.make("lando");
const ctx = { providerId: "podman", remediation: "Run `lando setup` and retry.", env: {} } as const;

test.each([true, false, undefined])("emits canonical native init %s as equivalent YAML", (init) => {
  // Given
  const services = Object.fromEntries(
    Object.entries(networkPlan.services).map(([name, service]) => [
      name,
      { ...service, ...(init === undefined ? {} : { init }) },
    ]),
  );
  // When
  const document: unknown = Bun.YAML.parse(renderCompose({ ...networkPlan, services }, ctx));
  // Then
  if (init === undefined) expect(document).not.toHaveProperty("services.web.init");
  else expect(document).toHaveProperty("services.web.init", init);
});

test.each(["macvlan", undefined])("emits the canonical bridge driver %s with a bridge default", (driver) => {
  // Given a plan whose bridge driver exists only on NetworkingPlan.
  const plan: AppPlan = {
    ...networkPlan,
    networking: {
      perAppBridge: { name: "lando-networks", ...(driver === undefined ? {} : { driver }) },
    },
  };
  // When the provider renders Compose.
  const document: unknown = Bun.YAML.parse(renderCompose(plan, ctx));
  // Then the provider uses the canonical driver or its default.
  expect(document).toHaveProperty("networks.lando-networks.driver", driver ?? "bridge");
});

interface FileSystemCall {
  readonly operation: string;
  readonly path: string;
}

/** In-memory FileSystem fake: real behaviour for the writes compose emission performs. */
const makeFileSystemFake = () => {
  const calls: FileSystemCall[] = [];
  const files = new Map<string, string>();
  const directories = new Set<string>();
  const unsupported = (operation: string, path: string) =>
    Effect.fail(
      new FileIoError({
        message: `fake FileSystem does not support ${operation}`,
        path,
        remediation:
          "Ensure the reported path exists and is readable/writable by this user, then re-run the command.",
      }),
    );
  const layer = Layer.succeed(
    FileSystem,
    FileSystem.of({
      read: (path: string) =>
        Stream.fail(
          new FileIoError({
            message: "fake read",
            path,
            remediation:
              "Ensure the reported path exists and is readable/writable by this user, then re-run the command.",
          }),
        ),
      readText: (path: string) => unsupported("readText", path),
      write: (path: string, content: string | Uint8Array) => {
        calls.push({ operation: "write", path });
        files.set(path, String(content));
        return Effect.void;
      },
      append: (path: string) => unsupported("append", path),
      writeAtomic: (path: string, content: string | Uint8Array) => {
        calls.push({ operation: "writeAtomic", path });
        files.set(path, String(content));
        return Effect.void;
      },
      exists: (path: string) => Effect.succeed(files.has(path) || directories.has(path)),
      stat: (path: string) => unsupported("stat", path),
      lstat: (path: string) => unsupported("lstat", path),
      mkdir: (path: string) => {
        calls.push({ operation: "mkdir", path });
        directories.add(path);
        return Effect.void;
      },
      remove: (path: string) => unsupported("remove", path),
      readDir: (path: string) => unsupported("readDir", path),
      readFile: (path: string) => unsupported("readFile", path),
      writeFile: (path: string, content: string) => {
        calls.push({ operation: "writeFile", path });
        files.set(path, content);
        return Effect.void;
      },
    }),
  );
  return { calls, files, layer };
};
const appId = AppId.make("myapp");
const appRoot = AbsolutePath.make("/srv/apps/myapp");
const userDataRoot = AbsolutePath.make("/tmp/lando-data");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-14T00:00:00Z"),
  source: "compose-emit.test",
  runtime: 4 as const,
};

const servicePlan = (name: "web" | "database"): ServicePlan => ({
  name: ServiceName.make(name),
  type: name === "web" ? "node" : "postgres",
  provider: providerId,
  artifact: {
    kind: "ref",
    ref: name === "web" ? "node:22-alpine" : "postgres:16-alpine",
  },
  environment: name === "web" ? { NODE_ENV: "development" } : { POSTGRES_PASSWORD: "lando" },
  mounts:
    name === "web"
      ? [
          {
            type: "bind",
            source: appRoot,
            target: PortablePath.make("/app"),
            readOnly: false,
            excludes: ["node_modules"],
            includes: [],
            realization: "passthrough",
            role: "app",
          },
          {
            type: "bind",
            source: "/srv/shared/config",
            target: PortablePath.make("/config"),
            readOnly: true,
            realization: "passthrough",
          },
        ]
      : [
          {
            type: "volume",
            store: "myapp_database_data",
            target: PortablePath.make("/var/lib/postgresql/data"),
            readOnly: false,
          },
        ],
  endpoints:
    name === "web"
      ? [
          {
            kind: "published",
            port: 3000,
            protocol: "http",
            name: "http",
            publication: { hostPort: 3000 },
          },
          { kind: "internal", port: 9229, protocol: "tcp", name: "debug" },
        ]
      : [{ kind: "internal", port: 5432, protocol: "tcp", name: "database" }],
  routes: [],
  dependsOn:
    name === "web"
      ? [{ service: ServiceName.make("database"), condition: "service_started", required: true }]
      : [],
  hostAliases: [],
  metadata,
  extensions: {},
});

const database = servicePlan("database");
const web = servicePlan("web");

const plan: AppPlan = {
  id: appId,
  name: "My App",
  slug: "myapp",
  root: appRoot,
  provider: providerId,
  services: { [web.name]: web, [database.name]: database },
  routes: [],
  stores: [
    { name: "myapp_database_data", scope: "service", kind: "data" },
    { name: "lando-cache-npm", scope: "global", kind: "cache", key: "npm" },
  ],
  fileSync: [],
  metadata,
  extensions: {},
};

/** The plan carries no identity, so ownership is derived from its root the way the writer derives it. */
const ownerKey = appIdentityKey("owner", appRoot);

test.each([
  { mode: 0o755, octal: "755" },
  { mode: 0o1770, octal: "1770" },
  { mode: 0o2770, octal: "2770" },
  { mode: 0o3770, octal: "3770" },
  { mode: 1770, octal: "3352" },
])("tmpfs bitmask $mode remains coherent across Docker, Podman and Compose", ({ mode, octal }) => {
  const mounted: ServicePlan = {
    ...web,
    mounts: [
      {
        type: "tmpfs",
        target: PortablePath.make("/run/app"),
        readOnly: false,
        options: `size=67108864,mode=${octal}`,
      },
      {
        type: "tmpfs",
        target: PortablePath.make("/run:app"),
        readOnly: true,
        options: `size=67108864,mode=${octal}`,
      },
    ],
  };
  expect(containerHostConfigFragment(plan, mounted).Tmpfs).toEqual({
    "/run/app": `size=67108864,mode=${octal}`,
    "/run:app": `ro,size=67108864,mode=${octal}`,
  });
  for (const providerId of ["docker", "podman"]) {
    const document = Bun.YAML.parse(
      renderCompose(
        { ...plan, services: { [mounted.name]: mounted } },
        { providerId, remediation: "Retry.", env: {} },
      ),
    );
    expect(document).toMatchObject({
      services: {
        web: {
          tmpfs: [`/run/app:size=67108864,mode=${octal}`],
          volumes: [{ type: "tmpfs", target: "/run:app", read_only: true, tmpfs: { size: 67108864, mode } }],
        },
      },
    });
  }
});

test.each(["mode=1780", "mode=-1", "mode=1.5", "mode="])(
  "Compose rejects invalid octal tmpfs option %s",
  (options) => {
    const mounted: ServicePlan = {
      ...web,
      mounts: [{ type: "tmpfs", target: PortablePath.make("/run:app"), readOnly: false, options }],
    };
    expect(() =>
      renderCompose(
        { ...plan, services: { [mounted.name]: mounted } },
        { providerId: "docker", remediation: "Retry.", env: {} },
      ),
    ).toThrow("requires octal text");
  },
);

const topLevelKeys = (content: string): string[] =>
  content
    .split("\n")
    .filter((line) => /^[a-z]/u.test(line))
    .map((line) => line.slice(0, line.indexOf(":")));

const serviceKeys = (content: string, service: string): string[] => {
  const lines = content.split("\n");
  const start = lines.indexOf(`  ${service}:`);
  const end = lines.findIndex((line, index) => index > start && /^ {2}[a-z]/u.test(line));
  const section = lines.slice(start + 1, end === -1 ? lines.length : end);

  return section
    .filter((line) => /^ {4}[a-z_]+:/u.test(line))
    .map((line) => line.trim().slice(0, line.trim().indexOf(":")));
};

describe("Podman Compose emission", () => {
  test.each(["passthrough", "accelerated"] as const)(
    "preserves colon targets in Compose long mounts when %s",
    (realization) => {
      // Given
      const withColons: ServicePlan = {
        ...web,
        mounts: [
          {
            type: "bind",
            source: appRoot,
            target: PortablePath.make("/app:ro"),
            readOnly: true,
            realization,
            excludes: [],
            includes: [],
            role: "app",
            ...(realization === "accelerated" ? { mountKey: "app-mount" } : {}),
          },
          {
            type: "bind",
            source: "/host/config",
            target: PortablePath.make("/config:v1"),
            readOnly: false,
            realization,
            ...(realization === "accelerated" ? { mountKey: "mount-c0f10001" } : {}),
          },
          {
            type: "volume",
            store: "named",
            target: PortablePath.make("/named:v1"),
            readOnly: true,
          },
          {
            type: "tmpfs",
            target: PortablePath.make("/tmp:v1"),
            readOnly: false,
            options: "size=8m,mode=1777",
          },
          {
            type: "volume",
            store: "data",
            target: PortablePath.make("/data:v1"),
            readOnly: true,
          },
          {
            type: "bind",
            source: "/srv/apps/myapp/config",
            target: PortablePath.make("/etc/config:v1"),
            readOnly: true,
            realization: "passthrough",
          },
        ],
        extensions: { compose: { configs: [{ source: "config", target: "/etc/config:v1" }] } },
      };
      // When
      const parsed = Bun.YAML.parse(
        renderCompose(
          {
            ...plan,
            services: { [withColons.name]: withColons },
            extensions: { compose: { configs: { config: { file: "config" } } } },
          },
          ctx,
        ),
      );
      // Then
      expect(parsed).toMatchObject({
        services: {
          web: {
            volumes: [
              {
                type: realization === "accelerated" ? "volume" : "bind",
                source: realization === "accelerated" ? "My-App-web-app-mount" : appRoot,
                target: "/app:ro",
                read_only: true,
              },
              {
                type: realization === "accelerated" ? "volume" : "bind",
                source: realization === "accelerated" ? "My-App-web-mount-c0f10001" : "/host/config",
                target: "/config:v1",
                read_only: false,
              },
              { type: "volume", source: "named", target: "/named:v1", read_only: true },
              {
                type: "tmpfs",
                target: "/tmp:v1",
                read_only: false,
                tmpfs: { size: "8m", mode: 0o1777 },
              },
              { type: "volume", source: "data", target: "/data:v1", read_only: true },
              { type: "bind", source: "/srv/apps/myapp/config", target: "/etc/config:v1", read_only: true },
            ],
          },
        },
      });
      expect(parsed).not.toHaveProperty("services.web.tmpfs");
    },
  );

  test("renders AppPlan services, networks, volumes, and ports as Compose v3 YAML", () => {
    const content = renderCompose(plan, ctx);

    expect(content).toStartWith('version: "3.9"\nservices:\n');
    expect(content).toContain("  web:\n");
    expect(content).toContain('    image: "node:22-alpine"\n');
    expect(content).toContain('      - "127.0.0.1:3000:3000"\n');
    expect(content).toContain('    expose:\n      - "9229"\n');
    expect(content).toContain('      NODE_ENV: "development"\n');
    expect(content).toContain('      - "/srv/apps/myapp:/app"\n');
    expect(content).toContain('      - "/srv/shared/config:/config:ro"\n');
    expect(content).toContain('      database:\n        condition: "service_started"\n');
    expect(content).toContain("  database:\n");
    expect(content).toContain('    image: "postgres:16-alpine"\n');
    expect(content).toContain('    expose:\n      - "5432"\n');
    expect(content).toContain('      POSTGRES_PASSWORD: "lando"\n');
    expect(content).toContain('      - "myapp_database_data:/var/lib/postgresql/data"\n');
    expect(content).toContain("networks:\n");
    expect(content).toContain("  lando-myapp:\n");
    expect(content).toContain('    driver: "bridge"\n');
    expect(content).toContain("volumes:\n  myapp_database_data:\n");
    expect(content).toContain(
      '  lando-cache-npm:\n    labels:\n      dev.lando.app: "myapp"\n      dev.lando.provider: "lando"\n      dev.lando.scope: "global"\n      dev.lando.storage-kind: "cache"\n      dev.lando.store: "lando-cache-npm"\n',
    );
  });

  test("renders preserved user labels on services", () => {
    const labeledWeb: ServicePlan = {
      ...web,
      extensions: { compose: { labels: { "example.com/role": "web", "dev.lando.app": "user-value" } } },
    };
    const content = renderCompose(
      {
        ...plan,
        services: { [labeledWeb.name]: labeledWeb, [database.name]: database },
      },
      ctx,
    );

    expect(content).toContain(
      `    labels:\n      dev.lando.app: "myapp"\n      dev.lando.app-root: "/srv/apps/myapp"\n      dev.lando.create-config: "${commonContainerLabels(plan, labeledWeb)["dev.lando.create-config"]}"\n      dev.lando.service: "web"\n      example.com/role: "web"\n`,
    );
  });

  test("renders Compose config grants as read-only bind volumes", () => {
    const webWithConfigs: ServicePlan = {
      ...web,
      mounts: [
        ...web.mounts,
        ...["/phpini", "/usr/local/etc/php/conf.d/zz-custom.ini"].map((target) => ({
          type: "bind" as const,
          source: "/srv/apps/myapp/php.ini",
          target: PortablePath.make(target),
          realization: "passthrough" as const,
          readOnly: true,
        })),
      ],
      extensions: {
        compose: {
          configs: [
            { source: "phpini" },
            { source: "phpini", target: "/usr/local/etc/php/conf.d/zz-custom.ini" },
          ],
        },
      },
    };
    const content = renderCompose(
      {
        ...plan,
        services: { [webWithConfigs.name]: webWithConfigs, [database.name]: database },
        extensions: {
          compose: {
            configs: {
              phpini: { file: "./php.ini" },
            },
          },
        },
      },
      ctx,
    );

    expect(content).toContain('      - "/srv/apps/myapp:/app"\n');
    expect(content).toContain('      - "/srv/shared/config:/config:ro"\n');
    expect(content).toContain('      - "/srv/apps/myapp/php.ini:/phpini:ro"\n');
    expect(content).toContain(
      '      - "/srv/apps/myapp/php.ini:/usr/local/etc/php/conf.d/zz-custom.ini:ro"\n',
    );
    expect(content).not.toContain("configs:");
  });

  test("keeps Compose output inside the MVP key allowlist", () => {
    const content = renderCompose(plan, ctx);

    expect(topLevelKeys(content).sort()).toEqual(["networks", "services", "version", "volumes"]);
    expect(serviceKeys(content, "web").sort()).toEqual([
      "depends_on",
      "environment",
      "expose",
      "image",
      "labels",
      "networks",
      "ports",
      "volumes",
    ]);
    expect(serviceKeys(content, "database").sort()).toEqual([
      "environment",
      "expose",
      "image",
      "labels",
      "networks",
      "volumes",
    ]);
    expect(content).not.toContain("deploy:");
    expect(content).not.toContain("secrets:");
    expect(content).not.toContain("configs:");
  });

  test("depends_on condition healthy maps to service_healthy in Compose long-form", () => {
    const healthyWeb: ServicePlan = {
      ...web,
      dependsOn: [{ service: ServiceName.make("database"), condition: "service_healthy", required: true }],
    };
    const content = renderCompose(
      {
        ...plan,
        services: { [healthyWeb.name]: healthyWeb, [database.name]: database },
      },
      ctx,
    );

    expect(content).toContain('      database:\n        condition: "service_healthy"\n');
    expect(content).toContain('    depends_on:\n      database:\n        condition: "service_healthy"\n');
  });

  test("plain tmpfs mounts appear under tmpfs: with options and ro, not in volumes:", () => {
    const webWithTmpfs: ServicePlan = {
      ...web,
      mounts: [
        ...web.mounts,
        {
          type: "tmpfs",
          target: PortablePath.make("/tmp/cache"),
          readOnly: true,
          options: "size=64m,mode=1777",
        },
        {
          type: "tmpfs",
          target: PortablePath.make("/scratch"),
          readOnly: false,
        },
      ],
    };
    const content = renderCompose(
      {
        ...plan,
        services: { [webWithTmpfs.name]: webWithTmpfs, [database.name]: database },
      },
      ctx,
    );

    expect(content).toContain('    tmpfs:\n      - "/tmp/cache:ro,size=64m,mode=1777"\n      - "/scratch"\n');

    const lines = content.split("\n");
    const volumesIdx = lines.findIndex((l) => l === "    volumes:");
    const nextSectionIdx = lines.findIndex((l, i) => i > volumesIdx && /^ {4}[a-z]/u.test(l));
    const volumesLines = lines.slice(volumesIdx + 1, nextSectionIdx === -1 ? lines.length : nextSectionIdx);
    expect(volumesLines.every((l) => !l.includes("/tmp/cache") && !l.includes("/scratch"))).toBe(true);
  });

  test("colon-target tmpfs uses long volumes syntax and rejects unsupported option tokens", () => {
    const ok: ServicePlan = {
      ...web,
      mounts: [
        {
          type: "tmpfs",
          target: PortablePath.make("/run:x"),
          readOnly: true,
          options: "size=8m,mode=1770",
        },
      ],
    };
    const parsed = Bun.YAML.parse(renderCompose({ ...plan, services: { [ok.name]: ok } }, ctx));
    expect(parsed).toMatchObject({
      services: {
        web: {
          volumes: [
            {
              type: "tmpfs",
              target: "/run:x",
              read_only: true,
              tmpfs: { size: "8m", mode: 0o1770 },
            },
          ],
        },
      },
    });
    expect(parsed).not.toHaveProperty("services.web.tmpfs");

    const bad: ServicePlan = {
      ...web,
      mounts: [
        {
          type: "tmpfs",
          target: PortablePath.make("/run:x"),
          readOnly: false,
          options: "size=8m,uid=0",
        },
      ],
    };
    expect(() => renderCompose({ ...plan, services: { [bad.name]: bad } }, ctx)).toThrowError(
      expect.objectContaining({ providerId: "podman", operation: "emitCompose" }),
    );
  });

  test("duplicate mount targets fail at the provider boundary", () => {
    const dup: ServicePlan = {
      ...web,
      mounts: [
        {
          type: "bind",
          source: "/a",
          target: PortablePath.make("/dup"),
          readOnly: false,
          realization: "passthrough",
        },
        {
          type: "tmpfs",
          target: PortablePath.make("/dup"),
          readOnly: false,
        },
      ],
    };
    expect(() => renderCompose({ ...plan, services: { [dup.name]: dup } }, ctx)).toThrowError(
      expect.objectContaining({ providerId: "podman", operation: "emitCompose" }),
    );
  });

  test("a Compose config grant at a planned mount target fails at the provider boundary", () => {
    const granted: ServicePlan = {
      ...web,
      mounts: [
        { type: "tmpfs", target: PortablePath.make("/etc/app.ini"), readOnly: false },
        {
          type: "bind",
          source: "/srv/apps/myapp/app.ini",
          target: PortablePath.make("/etc/app.ini"),
          readOnly: true,
          realization: "passthrough",
        },
      ],
      extensions: { compose: { configs: [{ source: "appini", target: "/etc/app.ini" }] } },
    };
    expect(() =>
      renderCompose(
        {
          ...plan,
          services: { [granted.name]: granted },
          extensions: { compose: { configs: { appini: { file: "app.ini" } } } },
        },
        ctx,
      ),
    ).toThrowError(expect.objectContaining({ providerId: "podman", operation: "emitCompose" }));
  });

  test("nested bind under volume and keyed acceleration preserve plan order", () => {
    const nested: ServicePlan = {
      ...web,
      mounts: [
        {
          type: "bind",
          source: appRoot,
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "accelerated",
          role: "app",
          mountKey: "app-mount",
          excludes: ["vendor"],
        },
        {
          type: "volume",
          store: "myapp-web-vendor-shadow",
          target: PortablePath.make("/app/vendor"),
          readOnly: false,
        },
        {
          type: "bind",
          source: "/srv/apps/myapp/vendor/acme/sdk",
          target: PortablePath.make("/app/vendor/acme/sdk"),
          readOnly: false,
          realization: "passthrough",
        },
        {
          type: "bind",
          source: "/srv/extra",
          target: PortablePath.make("/extra"),
          readOnly: false,
          realization: "accelerated",
          mountKey: "mount-deadbeef",
        },
      ],
    };
    const content = renderCompose({ ...plan, services: { [nested.name]: nested } }, ctx);
    const entries = [
      '      - "My-App-web-app-mount:/app"',
      '      - "myapp-web-vendor-shadow:/app/vendor"',
      '      - "/srv/apps/myapp/vendor/acme/sdk:/app/vendor/acme/sdk"',
      '      - "My-App-web-mount-deadbeef:/extra"',
    ] as const;
    for (const entry of entries) expect(content).toContain(`${entry}\n`);
    const order = entries.map((entry) => content.indexOf(entry));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((left, right) => left - right));
  });

  test("uses long volume syntax only for subpath and disabled bind path creation", () => {
    const webWithMountOptions: ServicePlan = {
      ...web,
      mounts: [
        ...web.mounts,
        {
          type: "bind",
          source: "/srv/existing/config",
          target: PortablePath.make("/existing-config"),
          readOnly: false,
          createHostPath: false,
          realization: "passthrough",
        },
        {
          type: "bind",
          source: "/srv/synced",
          target: PortablePath.make("/synced"),
          readOnly: false,
          createHostPath: false,
          realization: "accelerated",
          mountKey: "mount-synced",
        },
      ],
    };
    const databaseWithSubpath: ServicePlan = {
      ...database,
      mounts: [
        {
          type: "volume",
          store: "myapp_database_data",
          target: PortablePath.make("/var/lib/postgresql/data"),
          readOnly: true,
          subpath: "tenant",
        },
      ],
    };

    const content = renderCompose(
      {
        ...plan,
        services: {
          [webWithMountOptions.name]: webWithMountOptions,
          [databaseWithSubpath.name]: databaseWithSubpath,
        },
      },
      ctx,
    );

    expect(content).toContain('      - "/srv/apps/myapp:/app"\n');
    expect(content).toContain('      - "/srv/shared/config:/config:ro"\n');
    expect(content).toContain('      - "My-App-web-mount-synced:/synced"\n');
    expect(content).toContain(
      '      - type: "bind"\n        source: "/srv/existing/config"\n        target: "/existing-config"\n        read_only: false\n        bind:\n          create_host_path: false\n',
    );
    expect(content).toContain(
      '      - type: "volume"\n        source: "myapp_database_data"\n        target: "/var/lib/postgresql/data"\n        read_only: true\n        volume:\n          subpath: "tenant"\n',
    );
    expect(content).not.toContain('      - "/srv/existing/config:/existing-config"\n');
    expect(content).not.toContain('      - "myapp_database_data:/var/lib/postgresql/data:ro"\n');
  });

  test("writes compose.yml through FileSystem under the per-app data directory", async () => {
    const fileSystem = makeFileSystemFake();
    const result = await Effect.runPromise(
      emitCompose(plan, { userDataRoot, ctx }).pipe(Effect.provide(fileSystem.layer)),
    );

    expect(result.path).toBe(join(userDataRoot, "apps", "myapp", "compose.yml"));
    expect(composePath(plan, { userDataRoot, ctx })).toBe(join(userDataRoot, "apps", "myapp", "compose.yml"));
    expect(result.content).toStartWith('version: "3.9"\n');
    expect(fileSystem.calls.some((call) => call.operation === "mkdir")).toBe(true);
    expect(fileSystem.calls.some((call) => call.operation === "writeAtomic")).toBe(true);
    expect(
      fileSystem.calls.some((call) => call.operation === "write" || call.operation === "writeFile"),
    ).toBe(false);
  });

  test("Given a podman ctx and an unbuilt artifact, When emitting, Then the failure carries the caller providerId", async () => {
    // Given
    const fileSystem = makeFileSystemFake();
    const { artifact: _artifact, ...unbuilt } = web;

    // When
    const error = await Effect.runPromise(
      emitCompose(
        { ...plan, services: { [unbuilt.name]: unbuilt, [database.name]: database } },
        { userDataRoot, ctx },
      ).pipe(Effect.flip, Effect.provide(fileSystem.layer)),
    );

    // Then
    expect(error.providerId).toBe("podman");
    expect(error.operation).toBe("emitCompose");
    expect(error.remediation).toBe(ctx.remediation);
    expect(fileSystem.calls).toEqual([]);
  });

  test("Given a podman ctx, When renderCompose rejects accelerated bind without mountKey, Then the thrown error names that providerId", () => {
    // Given
    const missingKey: ServicePlan = {
      ...database,
      mounts: [
        {
          type: "bind",
          source: "/host",
          target: PortablePath.make("/nope"),
          readOnly: false,
          realization: "accelerated",
        },
      ],
    };

    // When / Then
    expect(() => renderCompose({ ...plan, services: { [missingKey.name]: missingKey } }, ctx)).toThrowError(
      expect.objectContaining({ providerId: "podman", operation: "emitCompose" }),
    );
  });

  test("composePath uses native separators and preserves absolute roots", () => {
    for (const root of ["/data", "/data/", "/data/.", "/"]) {
      expect(composePath(plan, { userDataRoot: root, ctx })).toBe(join(root, "apps", "myapp", "compose.yml"));
    }

    const content = renderCompose(plan, ctx);
    const volumeLines = content.split("\n").filter((line) => /^ {6}- "\//.test(line));
    expect(volumeLines.length).toBeGreaterThan(0);
  });

  test("renders typed NetworkingPlan custom shared network membership", () => {
    const content = renderCompose(
      {
        ...plan,
        networking: {
          perAppBridge: { name: "custom-app-net", driver: "bridge" },
          sharedNetworkMembership: {
            name: "custom-shared-net",
            aliases: { [web.name]: ["web.custom.internal"] },
          },
        },
      },
      ctx,
    );

    expect(content).toContain("      custom-app-net:\n");
    expect(content).toContain(
      '      custom-shared-net:\n        aliases:\n          - "web.myapp.internal"\n          - "web.custom.internal"',
    );
    expect(content).toContain('  custom-app-net:\n    driver: "bridge"');
    expect(content).toContain('  custom-shared-net:\n    external: true\n    name: "custom-shared-net"');
    expect(content).not.toContain("lando_bridge_network");
  });

  test("omits shared compose network for per-app-only NetworkingPlan", () => {
    const content = renderCompose(
      {
        ...plan,
        networking: { perAppBridge: { name: "custom-app-net", driver: "bridge" } },
      },
      ctx,
    );

    expect(content).toContain("      custom-app-net:\n");
    expect(content).toContain('  custom-app-net:\n    driver: "bridge"');
    expect(content).toContain("aliases:");
    expect(content).not.toContain("lando_bridge_network");
  });
});

describe("Compose mapping-key quoting", () => {
  // Keys YAML would otherwise reinterpret: a colon splits the entry, a leading
  // indicator changes the node type, and bare `true`/`null`/`123` resolve to a
  // non-string key. Every one of these can reach the export through service
  // `environment` or preserved Compose `labels`.
  const oddKeys = {
    "com.example:role": "colon",
    "-leading": "dash",
    "@scope/pkg": "at",
    "#hash": "hash",
    "has space": "space",
    "": "empty",
    true: "bool-true",
    False: "bool-false-cased",
    null: "null-word",
    "~": "tilde",
    123: "int",
    "0x1f": "hex",
    "1e3": "exp",
    ".inf": "infinity",
    yes: "legacy-bool",
    off: "legacy-bool-off",
  } as const;

  const oddKeyPlan = (): AppPlan => {
    const labeled: ServicePlan = {
      ...web,
      environment: { ...oddKeys, NODE_ENV: "development" },
      extensions: { compose: { labels: { ...oddKeys, "example.com/role": "web" } } },
    };
    return { ...plan, services: { [labeled.name]: labeled, [database.name]: database } };
  };

  test("quotes mapping keys YAML would reinterpret and leaves plain keys bare", () => {
    const content = renderCompose(oddKeyPlan(), ctx);

    // Lexical assertions: JS object-key coercion would hide `true`/`null`/`123`
    // differences in a structural comparison, so pin the emitted bytes too.
    expect(content).toContain('      "com.example:role": "colon"\n');
    expect(content).toContain('      "-leading": "dash"\n');
    expect(content).toContain('      "@scope/pkg": "at"\n');
    expect(content).toContain('      "#hash": "hash"\n');
    expect(content).toContain('      "has space": "space"\n');
    expect(content).toContain('      "": "empty"\n');
    expect(content).toContain('      "true": "bool-true"\n');
    expect(content).toContain('      "False": "bool-false-cased"\n');
    expect(content).toContain('      "null": "null-word"\n');
    expect(content).toContain('      "~": "tilde"\n');
    expect(content).toContain('      "123": "int"\n');
    expect(content).toContain('      "0x1f": "hex"\n');
    expect(content).toContain('      "1e3": "exp"\n');
    expect(content).toContain('      ".inf": "infinity"\n');
    expect(content).toContain('      "yes": "legacy-bool"\n');
    expect(content).toContain('      "off": "legacy-bool-off"\n');

    // Plain keys must stay bare so the export keeps reading like Compose.
    expect(content).toContain('      NODE_ENV: "development"\n');
    expect(content).toContain('      example.com/role: "web"\n');
    expect(content).toContain('      dev.lando.app: "myapp"\n');
    expect(content).toContain("  web:\n");
    expect(content).toContain("  lando-myapp:\n");
    expect(content).toContain("  myapp_database_data:\n");
  });

  test("round-trips every odd key shape through a YAML parse", () => {
    const content = renderCompose(oddKeyPlan(), ctx);
    const parsed = Bun.YAML.parse(content) as {
      readonly services: Record<string, { readonly environment: Record<string, string> }>;
    };

    // Object.keys stringifies coerced keys, so compare the full map: a key that
    // YAML re-resolved (`0x1f` -> 31, `1e3` -> 1000, `~` -> null) lands here as a
    // different property name and fails this equality.
    expect(parsed.services.web?.environment).toEqual({ ...oddKeys, NODE_ENV: "development" });
  });

  test("keeps string values that read as numbers, booleans, or null as strings", () => {
    const scalarish: ServicePlan = {
      ...web,
      environment: { NUMERIC: "123", BOOLEAN: "true", NULLISH: "null", EMPTY: "", VERSION: "1.10" },
    };
    const content = renderCompose(
      { ...plan, services: { [scalarish.name]: scalarish, [database.name]: database } },
      ctx,
    );
    const parsed = Bun.YAML.parse(content) as {
      readonly services: Record<string, { readonly environment: Record<string, unknown> }>;
    };

    expect(parsed.services.web?.environment).toEqual({
      NUMERIC: "123",
      BOOLEAN: "true",
      NULLISH: "null",
      EMPTY: "",
      VERSION: "1.10",
    });
  });

  test("emitted compose YAML round-trips danger-corpus values and ambiguous keys", () => {
    const environment = yamlRoundTripRecord();
    const labeled: ServicePlan = {
      ...web,
      name: ServiceName.make("yes"),
      environment,
      mounts: [
        {
          type: "volume",
          store: "yes",
          target: PortablePath.make("/data"),
          readOnly: false,
        },
      ],
      extensions: { compose: { labels: { true: "bool-key", "example.com/role": "web" } } },
    };
    const dangerPlan: AppPlan = {
      ...plan,
      services: { [labeled.name]: labeled, [database.name]: database },
      stores: [...plan.stores, { name: "yes", scope: "service", kind: "data" }],
    };
    const content = renderCompose(dangerPlan, ctx);
    const parsed = Bun.YAML.parse(content) as {
      readonly services: Record<
        string,
        {
          readonly environment: Record<string, string>;
          readonly labels: Record<string, string>;
        }
      >;
      readonly volumes: Record<string, unknown>;
    };

    expect(parsed.services.yes?.environment).toEqual(environment);
    expect(parsed.services.yes?.labels).toMatchObject({ true: "bool-key" });
    expect(Object.keys(parsed.services)).toContain("yes");
    expect(parsed.volumes).toHaveProperty("yes");
  });

  test("round-trips the whole exported document structurally", () => {
    const parsed = Bun.YAML.parse(renderCompose(plan, ctx)) as Record<string, unknown>;

    // `depends_on.required` is computed in the plan but intentionally not
    // exported; the serializer emits only `condition` as the long-form
    // depends_on key, so the expected model carries `condition` alone.
    expect(parsed).toEqual({
      version: "3.9",
      services: {
        web: {
          image: "node:22-alpine",
          ports: ["127.0.0.1:3000:3000"],
          expose: ["9229"],
          environment: { NODE_ENV: "development" },
          volumes: ["/srv/apps/myapp:/app", "/srv/shared/config:/config:ro"],
          depends_on: { database: { condition: "service_started" } },
          labels: {
            "dev.lando.app": "myapp",
            "dev.lando.app-root": "/srv/apps/myapp",
            "dev.lando.create-config": expect.stringMatching(/^v4:[a-f0-9]{64}$/u),
            "dev.lando.service": "web",
          },
          networks: {
            "lando-myapp": { aliases: ["web"] },
            lando_bridge_network: { aliases: expect.any(Array) },
          },
        },
        database: {
          image: "postgres:16-alpine",
          expose: ["5432"],
          environment: { POSTGRES_PASSWORD: "lando" },
          volumes: ["myapp_database_data:/var/lib/postgresql/data"],
          labels: {
            "dev.lando.app": "myapp",
            "dev.lando.app-root": "/srv/apps/myapp",
            "dev.lando.create-config": expect.stringMatching(/^v4:[a-f0-9]{64}$/u),
            "dev.lando.service": "database",
          },
          networks: {
            "lando-myapp": { aliases: ["database"] },
            lando_bridge_network: { aliases: expect.any(Array) },
          },
        },
      },
      networks: {
        "lando-myapp": { driver: "bridge" },
        lando_bridge_network: { external: true, name: "lando_bridge_network" },
      },
      volumes: {
        myapp_database_data: {
          labels: {
            "dev.lando.app": "myapp",
            "dev.lando.provider": "lando",
            "dev.lando.scope": "service",
            "dev.lando.store": "myapp_database_data",
            "dev.lando.volume-owner": "/srv/apps/myapp",
            "dev.lando.volume-selector": `lando:myapp:${ownerKey}:data`,
          },
        },
        "lando-cache-npm": {
          labels: {
            "dev.lando.app": "myapp",
            "dev.lando.provider": "lando",
            "dev.lando.scope": "global",
            "dev.lando.storage-kind": "cache",
            "dev.lando.store": "lando-cache-npm",
            "dev.lando.volume-owner": "/.lando/global-cache",
            "dev.lando.volume-selector": `lando:@global-cache:${appIdentityKey("owner", "/.lando/global-cache")}:cache:global`,
          },
        },
      },
    });
  });
});
