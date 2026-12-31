import { describe, expect, test } from "bun:test";
import { ServiceTypeError } from "@lando/sdk/errors";
import { LandofileShape, type ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";

import { tcpProbe } from "../src/services/_tcp-probe.ts";
import { APACHE_LISTEN_BUILD_STEP_ID } from "../src/services/apache.ts";
import { LANDO_ERROR_PAGE_DIR, apacheErrorPageDirectives } from "../src/services/http-errors.ts";
import { apacheHiddenPathDirectives } from "../src/services/http-hidden-paths.ts";
import {
  PHP_FEATURE_ID,
  SUPPORTED_PHP_VERSIONS,
  php82ServiceType,
  php83ServiceType,
  php85ServiceType,
  php86ServiceType,
  phpServiceFeature,
} from "../src/services/php.ts";
import { resolvePhpRuntimePolicy } from "../src/services/php-runtime-policy.ts";
import { APACHE_DEFAULT_SITE_BUILD_STEP_ID } from "../src/services/php-via.ts";
import { apacheLauncherDirectives } from "./support/apache-directives.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { inlineMountFrom } from "./support/error-pages.ts";

const metadata = {
  resolvedAt: "2026-05-17T22:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const APP_ROOT = "/srv/apps/myapp";
const featureOverrides = new Map([[PHP_FEATURE_ID, phpServiceFeature]]);

const decodeService = (raw: unknown): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { web: raw },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return service;
};

const composePhpPlan = (serviceType: ServiceType, raw: unknown, appRoot = APP_ROOT): Promise<ServicePlan> =>
  composeServicePlan({
    serviceType,
    service: decodeService(raw),
    appRoot,
    appName: "myapp",
    serviceName: "web",
    metadata,
    featureOverrides,
  });

test.each([
  "php:8.3-apache-bookworm",
  "docker.io/library/php:8.3-apache-bookworm",
  "index.docker.io/php:8.3-apache-bookworm",
  "registry-1.docker.io/library/php:8.3-apache-bookworm",
])("recognizes official PHP alias %s as catalog-owned", (image) => {
  const service = decodeService({ type: "php:8.3", image });
  expect(resolvePhpRuntimePolicy(service, "8.3", "apache").artifactSource).toBe("stock");
});

test.each([
  "ghcr.io/library/php:8.3-apache-bookworm",
  "localhost/php:8.3-apache-bookworm",
  `php:8.3-apache-bookworm@sha256:${"a".repeat(64)}`,
])("retains custom PHP identity for %s", (image) => {
  const service = decodeService({ type: "php:8.3", image });
  expect(resolvePhpRuntimePolicy(service, "8.3", "apache").artifactSource).toBe("image");
});

interface PlannedBuildStep {
  readonly id?: string;
  readonly user?: string;
  readonly command: string | ReadonlyArray<string>;
}

const buildStepsFor = (plan: ServicePlan): ReadonlyArray<PlannedBuildStep> => {
  const features = plan.extensions["@lando/core/service-features"] as
    | { readonly buildSteps?: ReadonlyArray<PlannedBuildStep> }
    | undefined;
  return features?.buildSteps ?? [];
};

const expectRejectsToThrow = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
  let rejected = false;
  await promise.then(
    () => undefined,
    (error: unknown) => {
      rejected = true;
      const message =
        error instanceof ServiceTypeError
          ? [error.message, ...(error.issues ?? []).map((issue) => issue.suggestion ?? "")].join(" ")
          : error instanceof Error
            ? error.message
            : String(error);
      expect(message).toMatch(pattern);
    },
  );
  expect(rejected).toBe(true);
};

describe("php ServiceType — supported versions and frameworks", () => {
  test("exposes the complete PHP version catalog", () => {
    expect([...SUPPORTED_PHP_VERSIONS]).toEqual(["8.1", "8.2", "8.3", "8.4", "8.5", "8.6"]);
  });
});

describe("PHP Apache upload directories", () => {
  test.each([undefined, 8080])("protects upload directories inside the site with port %j", async (port) => {
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      webroot: "public.v1",
      allowOverride: true,
      uploadDirs: ["sites/*/files", "uploads*"],
      ...(port === undefined ? {} : { port }),
    });
    const directives = apacheLauncherDirectives(plan.command, "apache2-foreground");
    const start = directives.indexOf(
      '<DirectoryMatch "(?i)^/app/public\\\\.v1/(?:sites/[^/]*/files|uploads[^/]*)(?:/|$)">',
    );
    expect(start).toBeGreaterThan(-1);
    expect(directives.slice(start, start + 8)).toEqual([
      '<DirectoryMatch "(?i)^/app/public\\\\.v1/(?:sites/[^/]*/files|uploads[^/]*)(?:/|$)">',
      "<IfModule php_module>",
      "php_admin_flag engine off",
      "</IfModule>",
      '<FilesMatch "(?i)\\.php$">',
      "Require all denied",
      "</FilesMatch>",
      "</DirectoryMatch>",
    ]);
    if (port !== undefined) {
      expect(start).toBeGreaterThan(directives.indexOf("<VirtualHost *:8080>"));
      expect(start + 8).toBeLessThan(directives.indexOf("</VirtualHost>"));
    }
  });

  test("joins a filesystem-root webroot with exactly one separator", async () => {
    // Given
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      webroot: "/",
      uploadDirs: ["app/uploads"],
    });
    // When
    const directives = apacheLauncherDirectives(plan.command, "apache2-foreground");
    // Then
    expect(directives).toContain('<DirectoryMatch "(?i)^/(?:app/uploads)(?:/|$)">');
  });

  test.each([
    { command: ["custom"] },
    { entrypoint: ["custom"] },
    { image: "custom/php:8.3" },
    { build: { context: "." } },
    { uploadDirs: [] },
  ])("does not add upload directives for %j", async (config) => {
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      uploadDirs: ["uploads"],
      ...config,
    });
    const command = Array.isArray(plan.command) ? plan.command.join("\n") : (plan.command ?? "");
    expect(command).not.toContain("DirectoryMatch");
  });
});

describe("php:8.2 ServiceType", () => {
  test("plans a default PHP 8.2 web service with framework=none defaults", async () => {
    const plan = await composePhpPlan(php82ServiceType, { type: "php:8.2" });

    expect(plan.type).toBe("php:8.2");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "php:8.2-apache-bookworm" });
    expect(String(plan.workingDirectory)).toBe("/app");

    expect(String(serviceAppMount(plan)?.source)).toBe(APP_ROOT);
    expect(String(serviceAppMount(plan)?.target)).toBe("/app");
    expect(serviceAppMount(plan)?.readOnly).toBe(false);

    expect(
      plan.mounts
        .filter((mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"))
        .map((mount) => String(mount.target)),
    ).toEqual([
      "/usr/local/share/lando/php-extensions.txt",
      `${LANDO_ERROR_PAGE_DIR}/403.html`,
      `${LANDO_ERROR_PAGE_DIR}/404.html`,
    ]);

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 80, protocol: "http", name: "web", primary: true },
    ]);

    expect(plan.healthcheck).toEqual({
      kind: "tcp",
      target: { port: 80, transport: "tcp", names: [], primary: false },
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds: 10,
    });

    expect(plan.environment).toMatchObject({
      LANDO: "ON",
      LANDO_APP_NAME: "myapp",
      LANDO_APP_KIND: "user",
      LANDO_APP_ROOT: "/app",
      LANDO_PROJECT: "myapp",
      LANDO_PROJECT_MOUNT: "/app",
      LANDO_SERVICE_API: "4",
      LANDO_SERVICE_NAME: "web",
      LANDO_SERVICE_TYPE: "php:8.2",
      LANDO_WEBROOT: "/app",
      APACHE_DOCUMENT_ROOT: "/app",
    });

    expect(plan.extensions["lando-service-php"]).toEqual({
      allowOverride: false,
      webroot: "/app",
      version: "8.2",
      via: "apache",
    });
    expect(apacheLauncherDirectives(plan.command, "apache2-foreground")).not.toContain("AllowOverride All");
  });

  test("derives appName from appRoot basename when no explicit appName is provided", async () => {
    const plan = await composeServicePlan({
      serviceType: php82ServiceType,
      service: decodeService({ type: "php:8.2" }),
      appRoot: "/srv/apps/anotherapp",
      serviceName: "web",
      metadata,
      featureOverrides,
    });

    expect(plan.environment.LANDO_APP_NAME).toBe("anotherapp");
    expect(plan.environment.LANDO_PROJECT).toBe("anotherapp");
  });

  test("accepts framework=none without enabling AllowOverride", async () => {
    const plan = await composePhpPlan(php82ServiceType, { type: "php:8.2", framework: "none" });

    expect(String(plan.workingDirectory)).toBe("/app");
    expect(plan.environment.APACHE_DOCUMENT_ROOT).toBe("/app");
    expect(plan.environment.LANDO_WEBROOT).toBe("/app");
    expect(apacheLauncherDirectives(plan.command, "apache2-foreground")).not.toContain("AllowOverride All");
    expect(plan.extensions["lando-service-php"]).toMatchObject({ allowOverride: false, webroot: "/app" });
  });

  test.each(["drupal", "laravel", "wordpres"])(
    "rejects unsupported PHP framework %s with remediation",
    async (framework) => {
      await expect(composePhpPlan(php82ServiceType, { type: "php:8.2", framework })).rejects.toThrow(
        new RegExp(`Unsupported PHP framework "${framework}"\\.`),
      );
      await expect(composePhpPlan(php82ServiceType, { type: "php:8.2", framework })).rejects.toMatchObject({
        remediation: expect.stringContaining("wordpress, symfony, none"),
      });
    },
  );

  test("framework=wordpress keeps the app root as webroot", async () => {
    const plan = await composePhpPlan(php82ServiceType, { type: "php:8.2", framework: "wordpress" });

    expect(String(plan.workingDirectory)).toBe("/app");
    expect(plan.environment.APACHE_DOCUMENT_ROOT).toBe("/app");
    expect(plan.environment.LANDO_WEBROOT).toBe("/app");
    expect(plan.extensions["lando-service-php"]).toMatchObject({ allowOverride: false });
  });

  test("uses an explicit service webroot without enabling AllowOverride", async () => {
    const plan = await composePhpPlan(php82ServiceType, {
      type: "php:8.2",
      webroot: "/app/public",
    });

    expect(String(plan.workingDirectory)).toBe("/app");
    expect(plan.environment.APACHE_DOCUMENT_ROOT).toBe("/app/public");
    expect(apacheLauncherDirectives(plan.command, "apache2-foreground")).not.toContain("AllowOverride All");
  });

  test("enables AllowOverride only when the service explicitly requests it", async () => {
    const plan = await composePhpPlan(php82ServiceType, {
      type: "php:8.2",
      webroot: "/app/web",
      allowOverride: true,
    });

    expect(String(plan.workingDirectory)).toBe("/app");
    expect(plan.environment.APACHE_DOCUMENT_ROOT).toBe("/app/web");
    expect(apacheLauncherDirectives(plan.command, "apache2-foreground")).toContain("AllowOverride All");
  });

  test("user environment overrides framework defaults", async () => {
    const plan = await composePhpPlan(php82ServiceType, {
      type: "php:8.2",
      webroot: "/app/web",
      environment: { APACHE_DOCUMENT_ROOT: "/app/custom", FOO: "bar" },
    });

    expect(plan.environment.APACHE_DOCUMENT_ROOT).toBe("/app/custom");
    expect(plan.environment.LANDO_WEBROOT).toBe("/app/web");
    expect(plan.environment.FOO).toBe("bar");
  });

  test("propagates user image override and custom port", async () => {
    const plan = await composePhpPlan(php82ServiceType, {
      type: "php:8.2",
      image: "registry.example.com/php:8.2-custom",
      port: 8080,
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "registry.example.com/php:8.2-custom" });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 8080, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck?.kind).toBe("tcp");
    expect(plan.healthcheck).toEqual(tcpProbe(8080, 10));
  });
});

describe("php:8.3 ServiceType", () => {
  test("plans a default PHP 8.3 service", async () => {
    const plan = await composePhpPlan(php83ServiceType, { type: "php:8.3" });

    expect(plan.type).toBe("php:8.3");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "php:8.3-apache-bookworm" });
    expect(plan.environment.LANDO_SERVICE_TYPE).toBe("php:8.3");
    expect(plan.extensions["lando-service-php"]).toMatchObject({ version: "8.3" });
  });

  test("rejects unsupported PHP versions with remediation", async () => {
    await expect(composePhpPlan(php83ServiceType, { type: "php:9.0" })).rejects.toMatchObject({
      issues: [
        {
          path: ["type"],
          message: 'Unsupported PHP version "9.0".',
          suggestion:
            "Set type to one of: php:8.1, php:8.2, php:8.3, php:8.4, php:8.5, php:8.6 (got php:9.0).",
        },
      ],
    });
  });

  test("rejects versions outside the supported catalog", async () => {
    await expectRejectsToThrow(
      composePhpPlan(php82ServiceType, { type: "php:9.0" }),
      /Unsupported PHP version "9.0"/,
    );
  });

  test("rejects user environment that targets reserved LANDO_* keys", async () => {
    await expectRejectsToThrow(
      composePhpPlan(php82ServiceType, {
        type: "php:8.2",
        environment: { LANDO_PROJECT: "evil", FOO: "bar" },
      }),
      /reserved LANDO_\* keys.*LANDO_PROJECT/,
    );
  });

  test("rejects bare reserved key 'LANDO' on user environment", async () => {
    await expectRejectsToThrow(
      composePhpPlan(php82ServiceType, {
        type: "php:8.2",
        environment: { LANDO: "OFF" },
      }),
      /reserved LANDO_\* keys.*LANDO/,
    );
  });
});

describe("php:8.5 ServiceType", () => {
  test("plans a default PHP 8.5 service with the shared extension set", async () => {
    const plan = await composePhpPlan(php85ServiceType, { type: "php:8.5" });

    expect(plan.type).toBe("php:8.5");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "php:8.5-apache-bookworm" });
    expect(plan.environment.LANDO_SERVICE_TYPE).toBe("php:8.5");
    expect(plan.extensions["lando-service-php"]).toMatchObject({ version: "8.5" });
  });

  test("rejects composer 2.7.7 when planning php:8.5", async () => {
    await expectRejectsToThrow(
      composePhpPlan(php85ServiceType, { type: "php:8.5", composer: "2.7.7" }),
      /cannot run on PHP 8\.5/,
    );
  });
});

describe("php:8.6 ServiceType", () => {
  test("plans a selectable PHP 8.6 service against the official bookworm image", async () => {
    const plan = await composePhpPlan(php86ServiceType, { type: "php:8.6" });

    expect(plan.type).toBe("php:8.6");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "php:8.6-apache-bookworm" });
    expect(plan.environment.LANDO_SERVICE_TYPE).toBe("php:8.6");
    expect(plan.extensions["lando-service-php"]).toMatchObject({ version: "8.6" });
  });

  test("rejects composer 2.7.7 when planning php:8.6", async () => {
    await expectRejectsToThrow(
      composePhpPlan(php86ServiceType, { type: "php:8.6", composer: "2.7.7" }),
      /cannot run on PHP 8\.6/,
    );
  });
});

describe("php serving modes (via:)", () => {
  test("via apache is the explicit apache image and HTTP listener", async () => {
    const plan = await composePhpPlan(php82ServiceType, { type: "php:8.2", via: "apache" });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "php:8.2-apache-bookworm" });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 80, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.command?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(plan.command?.[2]).toContain('LANDO_HOST_OS:-}" = win32');
    expect(plan.command?.[2]).toContain("stat -c '%u:%g'");
    expect(plan.command?.[2]).toContain('usermod --uid "$lando_mount_uid" --gid "$lando_mount_gid" www-data');
  });

  test("starts a non-root Apache-served PHP service without writing config from PID 1", async () => {
    // Given / When: an identity the image ships, with home persistence declined
    // so the planned user is the only thing under test.
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      via: "apache",
      user: "www-data",
      home: false,
    });

    // Then: the planned user reaches the container and the launcher it runs
    // needs nothing that only root can do.
    expect(plan.user).toBe("www-data");
    const directives = apacheLauncherDirectives(plan.command, "apache2-foreground");
    expect(directives).toContain('DocumentRoot "/app"');

    const argv = plan.command as ReadonlyArray<string>;
    expect(argv.join("\n")).not.toMatch(/usermod|groupmod|a2enmod|a2dissite/u);
    expect(argv.filter((token) => token.includes("/etc/apache2"))).toEqual([]);
    expect(argv.join("\n")).not.toMatch(/>\s*\//u);
  });

  test("authored command keeps the image default site", async () => {
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      via: "apache",
      port: 8080,
      command: ["apache2-foreground"],
    });

    expect(plan.command).toEqual(["apache2-foreground"]);
    const ids = buildStepsFor(plan).map((step) => step.id);
    expect(ids).not.toContain(APACHE_DEFAULT_SITE_BUILD_STEP_ID);
    expect(ids).not.toContain(APACHE_LISTEN_BUILD_STEP_ID);
    expect(inlineMountFrom(plan, `${LANDO_ERROR_PAGE_DIR}/403.html`)).toBeUndefined();
    expect(inlineMountFrom(plan, `${LANDO_ERROR_PAGE_DIR}/404.html`)).toBeUndefined();
  });

  test("authored entrypoint keeps the image default site", async () => {
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      via: "apache",
      port: 8080,
      entrypoint: ["/custom-start"],
    });

    expect(plan.entrypoint).toEqual(["/custom-start"]);
    const ids = buildStepsFor(plan).map((step) => step.id);
    expect(ids).not.toContain(APACHE_DEFAULT_SITE_BUILD_STEP_ID);
    expect(ids).not.toContain(APACHE_LISTEN_BUILD_STEP_ID);
    expect(inlineMountFrom(plan, `${LANDO_ERROR_PAGE_DIR}/403.html`)).toBeUndefined();
    expect(inlineMountFrom(plan, `${LANDO_ERROR_PAGE_DIR}/404.html`)).toBeUndefined();
  });

  test("via apache derives its virtual host and listener from an authored port", async () => {
    // Given / When: an authored port on the default Apache-served shape.
    const plan = await composePhpPlan(php83ServiceType, { type: "php:8.3", via: "apache", port: 8080 });

    // Then: the launcher listens there and serves the app from a virtual host
    // bound to the same value, still as one synthetic directive stream.
    expect(apacheLauncherDirectives(plan.command, "apache2-foreground")).toEqual([
      "ServerName localhost",
      `ErrorLog "|/bin/sh -c 'exec /bin/cat >&3'"`,
      'CustomLog "|/bin/cat" vhost_combined',
      "LimitRequestBody 0",
      "Listen 8080",
      "<VirtualHost *:8080>",
      "ServerName localhost:80",
      "UseCanonicalName Off",
      "UseCanonicalPhysicalPort Off",
      'DocumentRoot "/app"',
      '<Directory "/app">',
      "Options -Indexes +FollowSymLinks",
      "AllowOverride None",
      "Require all granted",
      "</Directory>",
      'SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
      '<FilesMatch "\\.(?!php$)(?i:php)$">',
      "Require all denied",
      "</FilesMatch>",
      ...apacheErrorPageDirectives(),
      ...apacheHiddenPathDirectives(),
      "</VirtualHost>",
    ]);

    // And: the image's own listener is deleted during the build, so the service
    // answers on the planned port and not also on 80.
    const step = buildStepsFor(plan).find(({ id }) => id === APACHE_LISTEN_BUILD_STEP_ID);
    expect(step?.user).toBe("root");
    expect(String((step?.command as ReadonlyArray<string> | undefined)?.[2] ?? "")).toContain(
      "/etc/apache2/ports.conf",
    );
  });

  test("via apache without an authored port keeps the main-server launcher", async () => {
    // Given / When: no port, which is the shape every existing app already has.
    const plan = await composePhpPlan(php83ServiceType, { type: "php:8.3", via: "apache" });

    // Then: main-server directives, and the image keeps its own listener.
    expect(apacheLauncherDirectives(plan.command, "apache2-foreground")).toEqual([
      "ServerName localhost",
      `ErrorLog "|/bin/sh -c 'exec /bin/cat >&3'"`,
      'CustomLog "|/bin/cat" vhost_combined',
      "LimitRequestBody 0",
      'DocumentRoot "/app"',
      '<Directory "/app">',
      "Options -Indexes +FollowSymLinks",
      "AllowOverride None",
      "Require all granted",
      "</Directory>",
      'SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
      '<FilesMatch "\\.(?!php$)(?i:php)$">',
      "Require all denied",
      "</FilesMatch>",
      ...apacheErrorPageDirectives(),
      ...apacheHiddenPathDirectives(),
    ]);
    expect(buildStepsFor(plan).map(({ id }) => id)).not.toContain(APACHE_LISTEN_BUILD_STEP_ID);
  });

  test("a custom image owns its own listener", async () => {
    // Given / When: an image Lando did not build the launcher for.
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      image: "registry.example.com/php:8.3-custom",
      port: 8080,
    });

    // Then: Lando edits no configuration it does not own.
    expect(buildStepsFor(plan).map(({ id }) => id)).not.toContain(APACHE_LISTEN_BUILD_STEP_ID);
  });

  test("an authored /app mount replaces the default app-root bind", async () => {
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      mounts: [{ source: "./alternate", target: "/app", readOnly: true }],
    });

    expect(serviceAppMount(plan)).toBeUndefined();
    const appMounts = plan.mounts.filter((mount) => mount.target === "/app");
    expect(appMounts).toHaveLength(1);
    expect(appMounts[0]).toMatchObject({
      type: "bind",
      source: "/srv/apps/myapp/alternate",
      target: "/app",
      readOnly: true,
    });
  });

  test("an authored mount at another spelling of the moved app mount replaces the default bind", async () => {
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      appMount: { target: "/site" },
      mounts: [{ source: "./alternate", target: "/site/" }],
    });

    expect(serviceAppMount(plan)).toBeUndefined();
    const siteMounts = plan.mounts.filter((mount) => mount.target === "/site");
    expect(siteMounts).toHaveLength(1);
    expect(siteMounts[0]).toMatchObject({ type: "bind", source: "/srv/apps/myapp/alternate" });
  });

  test("plans authored PHP ini bind mounts alongside the app mount", async () => {
    const appRoot = "C:\\Users\\aaron\\Windows Projects\\windows-cms-fresh";
    const plan = await composePhpPlan(
      php83ServiceType,
      {
        type: "php:8.3",
        mounts: [
          {
            source: "./.lando/php/custom.ini",
            target: "/usr/local/etc/php/conf.d/zz-custom.ini",
            readOnly: true,
          },
        ],
      },
      appRoot,
    );

    expect(plan.mounts.filter((mount) => mount.type === "bind" && mount.role !== "app")).toHaveLength(1);
    expect(plan.mounts.find((mount) => mount.type === "bind" && mount.role !== "app")).toMatchObject({
      type: "bind",
      source: `${appRoot}\\.lando\\php\\custom.ini`,
      target: "/usr/local/etc/php/conf.d/zz-custom.ini",
      readOnly: true,
      realization: "passthrough",
    });
  });
  test("via fpm uses the fpm image and listens on 9000", async () => {
    const plan = await composePhpPlan(php82ServiceType, { type: "php:8.2", via: "fpm" });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "php:8.2-fpm-bookworm" });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 9000, protocol: "tcp", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toEqual(tcpProbe(9000, 10));
    expect(plan.environment.APACHE_DOCUMENT_ROOT).toBeUndefined();
    expect(plan.command?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(plan.command?.[2]).toContain("listen = 9000");
    expect(plan.command?.[2]).toContain('LANDO_HOST_OS:-}" = win32');
    expect(plan.command?.[2]).toContain("stat -c '%u:%g'");
    expect(plan.command?.[2]).toContain('usermod --uid "$lando_mount_uid" --gid "$lando_mount_gid" www-data');
    expect(plan.command?.[2]).toContain("exec php-fpm");
    expect(plan.command).not.toContain("apache2-foreground");
  });

  test("starts a non-root FPM PHP service without writing into the image config tree", async () => {
    // Given / When: an identity the image ships, with home persistence declined
    // so the planned user is the only thing under test.
    const plan = await composePhpPlan(php83ServiceType, {
      type: "php:8.3",
      via: "fpm",
      user: "www-data",
      home: false,
    });

    // Then: the pool override lands where that user can write and php-fpm is
    // pointed at it explicitly, rather than at the image's own pool directory.
    expect(plan.user).toBe("www-data");
    expect(plan.command?.slice(0, 2)).toEqual(["sh", "-c"]);
    const script = String(plan.command?.[2] ?? "");
    expect(script).toContain("exec php-fpm -y /tmp/lando-php-fpm.conf");
    expect(script).toContain("include=/usr/local/etc/php-fpm.conf");
    expect(script).toContain("listen = 9000");
    expect(script).not.toContain("/usr/local/etc/php-fpm.d");
    expect([...script.matchAll(/>\s*(\S+)/gu)].map((match) => match[1])).toEqual(["/tmp/lando-php-fpm.conf"]);
    // FPM serves no HTML, so it mounts none of the shared error pages.
    expect(inlineMountFrom(plan, `${LANDO_ERROR_PAGE_DIR}/403.html`)).toBeUndefined();
    expect(inlineMountFrom(plan, `${LANDO_ERROR_PAGE_DIR}/404.html`)).toBeUndefined();
  });

  test.each(["apache", "fpm"] as const)(
    "preserves an explicit service user for via %s without root-only worker remapping",
    async (via) => {
      const plan = await composePhpPlan(php82ServiceType, {
        type: "php:8.2",
        via,
        user: "root",
      });

      expect(plan.user).toBe("root");
      expect(plan.command?.[2]).not.toContain("lando_mount_owner");
      expect(plan.command?.[2]).not.toContain("usermod");
    },
  );

  test("via fpm listens on an authored port", async () => {
    const plan = await composePhpPlan(php82ServiceType, { type: "php:8.2", via: "fpm", port: 9070 });

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 9070, protocol: "tcp", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toEqual(tcpProbe(9070, 10));
    expect(plan.command?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(plan.command?.[2]).toContain("listen = 9070");
    expect(plan.command?.[2]).toContain("exec php-fpm");
  });

  test("via fpm keeps the working directory separate from the webroot", async () => {
    const plan = await composePhpPlan(php82ServiceType, {
      type: "php:8.2",
      via: "fpm",
      webroot: "/app/web",
    });

    expect(String(plan.workingDirectory)).toBe("/app");
    expect(plan.environment.LANDO_WEBROOT).toBe("/app/web");
  });

  test("via cli idles without a web server or HTTP route", async () => {
    const plan = await composePhpPlan(php82ServiceType, { type: "php:8.2", via: "cli" });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "php:8.2-cli-bookworm" });
    expect(plan.endpoints).toEqual([]);
    expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);
    expect(plan.environment.APACHE_DOCUMENT_ROOT).toBeUndefined();
  });

  test("via cli accepts an empty routes list", async () => {
    const plan = await composePhpPlan(php82ServiceType, { type: "php:8.2", via: "cli", routes: [] });

    expect(plan.endpoints).toEqual([]);
    expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);
  });

  test("rejects unknown via with remediation", async () => {
    await expectRejectsToThrow(
      composePhpPlan(php82ServiceType, { type: "php:8.2", via: "nginx" }),
      /Unsupported PHP serving mode "nginx"\./,
    );
    await expectRejectsToThrow(
      composePhpPlan(php82ServiceType, { type: "php:8.2", via: "nginx" }),
      /via: apache, via: fpm, or via: cli/,
    );
  });

  test("rejects allowOverride under fpm", async () => {
    await expectRejectsToThrow(
      composePhpPlan(php82ServiceType, { type: "php:8.2", via: "fpm", allowOverride: true }),
      /allowOverride/,
    );
  });

  test("rejects allowOverride under cli", async () => {
    await expectRejectsToThrow(
      composePhpPlan(php82ServiceType, { type: "php:8.2", via: "cli", allowOverride: false }),
      /allowOverride/,
    );
  });

  test("rejects HTTP routes under cli", async () => {
    await expectRejectsToThrow(
      composePhpPlan(php82ServiceType, {
        type: "php:8.2",
        via: "cli",
        routes: [{ hostname: "app.lndo.site" }],
      }),
      /routes/,
    );
  });
});

import { serviceAppMount } from "@lando/sdk/schema";
