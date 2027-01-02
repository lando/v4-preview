import { describe, expect, test } from "bun:test";
import { LandofileShape, type ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type {
  AppFeatureContext,
  AppFeatureServiceMutators,
  AppFeatureServiceView,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import { ServiceConfigIssue } from "../src/services/_feature-helpers.ts";
import { tcpProbe } from "../src/services/_tcp-probe.ts";
import { LANDO_ERROR_PAGE_DIR } from "../src/services/http-errors.ts";
import {
  NGINX_FEATURE_ID,
  nginxPhpFpmWireFeature,
  nginxServiceFeature,
  nginxServiceType,
} from "../src/services/nginx.ts";
import {
  NGINX_DEFAULT_CONF_CONTENT,
  NGINX_DEFAULT_CONF_PATH,
  NGINX_SERVER_CONFIG_TARGET,
} from "../src/services/nginx-config.ts";
import { uploadDirRegex } from "../src/services/upload-dirs.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import {
  expectSharedErrorPagesInlineMounts,
  inlineFileFrom,
  inlineMountFrom,
} from "./support/error-pages.ts";
import { expectPhpFpmPathInfoWire } from "./support/php-fpm-path-info-wire.ts";

const metadata = {
  resolvedAt: "2026-05-18T08:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const APP_ROOT = "/srv/apps/myapp";
const SERVER_CONFIG_INCLUDE = `  include ${NGINX_SERVER_CONFIG_TARGET};`;
const featureOverrides = new Map([[NGINX_FEATURE_ID, nginxServiceFeature]]);

const decodeService = (raw: unknown, serviceName = "web"): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { [serviceName]: raw },
  });
  const service = landofile.services?.[ServiceName.make(serviceName)];
  if (service === undefined) throw new Error(`${serviceName} service missing`);
  return service;
};

const composeNginxPlan = (raw: unknown, serviceName = "web"): Promise<ServicePlan> =>
  composeServicePlan({
    serviceType: nginxServiceType,
    service: decodeService(raw, serviceName),
    appRoot: APP_ROOT,
    appName: "myapp",
    serviceName,
    metadata,
    featureOverrides,
  });

const planCommandText = (command: ServicePlan["command"]): string =>
  Array.isArray(command) ? command.join(" ") : typeof command === "string" ? command : "";

const uploadDirGuard = (globs: readonly string[]): string =>
  `    if ($fastcgi_script_name ~* "^/(?:${globs.map(uploadDirRegex).join("|")})/") { return 403; }`;

const expectUploadDirGuard = (command: string, globs = ["sites/*/files"]): void => {
  const deny = uploadDirGuard(globs);
  const phpLocation = "location ~ [^/]\\.php(/|$) {";
  expect(command).toContain(deny);
  expect(command.split(deny)).toHaveLength(2);
  expect(command.indexOf(deny)).toBeGreaterThan(command.indexOf(phpLocation));
  expect(command.indexOf(deny)).toBeGreaterThan(command.indexOf("fastcgi_split_path_info"));
  expect(command.indexOf(deny)).toBeLessThan(command.indexOf("if (!-f"));
  const pattern = deny.split('"')[1];
  expect(pattern).not.toContain(".*");
  expect(pattern).not.toContain("$");
  expect(command).not.toContain("deny all;");
};

// PHP's own ini decides request size. Front-controller uploads enter via `location /`,
// so the directive must sit at server scope, ahead of every location.
const expectServerScopeUnlimitedBody = (command: string): void => {
  const directive = "\n  client_max_body_size 0;\n";
  expect(command.split("client_max_body_size")).toHaveLength(2);
  expect(command).toContain(directive);
  expect(command.indexOf(directive)).toBeGreaterThan(command.indexOf("server {"));
  expect(command.indexOf(directive)).toBeLessThan(command.indexOf("location / {"));
};

const expectRejectsToThrow = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
  let rejected = false;
  await promise.then(
    () => undefined,
    (error: unknown) => {
      rejected = true;
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toMatch(pattern);
    },
  );
  expect(rejected).toBe(true);
};

describe("nginx ServiceType", () => {
  test.each([undefined, "appserver"])(
    "rejects unsafe webroots during resolution with backend %s",
    async (backend) => {
      // Given: either standalone nginx or a PHP-FPM frontend with an unsafe root.
      for (const webroot of ["web root", "/app/$host"] as const) {
        // When / Then: resolution fails before either launcher can use the root.
        await expectRejectsToThrow(
          composeNginxPlan({ type: "nginx", webroot, ...(backend === undefined ? {} : { backend }) }),
          /nginx webroot must be a path relative to the app mount/,
        );
      }
    },
  );

  test.each([undefined, "appserver"])("accepts a safe absolute webroot with backend %s", async (backend) => {
    // Given / When: a valid root uses every supported punctuation character.
    const webroot = "/app/web-root_1.x";
    const plan = await composeNginxPlan({
      type: "nginx",
      webroot,
      ...(backend === undefined ? {} : { backend }),
    });

    // Then: both launchers and the environment preserve the authored path.
    expect(plan.environment.LANDO_WEBROOT).toBe(webroot);
    expect(planCommandText(plan.command)).toContain(
      backend === undefined ? `root "${webroot}";` : `root ${webroot};`,
    );
  });

  test("serves /app with the generated static launcher when no backend is authored", async () => {
    // Given / When: a standalone nginx service with default web settings.
    const plan = await composeNginxPlan({ type: "nginx" });

    // Then: the launcher owns the static site and its error-page assets.
    const command = planCommandText(plan.command);
    expect(command).toContain("listen 80;");
    expect(command).toContain('root "/app";');
    expect(command).toContain("index index.html index.htm;");
    expect(command).toContain("location / { try_files $uri $uri/ =404; }");
    expect(command).toContain("error_page 403 /_lando/errors/403.html;");
    expect(command).toContain("error_page 404 /_lando/errors/404.html;");
    expect(command).toContain("alias /usr/share/lando/errors/;");
    expect(command).toContain("include /etc/nginx/conf.d/*.conf;");
    expect(command).toContain("absolute_redirect off;");
    expect(command).toContain("access_log /dev/stdout main;");
    expect(command).toContain("error_log /dev/stderr notice;");
    expect(command).toContain("location ~ /\\.(?!well-known(?:/|$)) {\n    return 403;\n  }");
    expect(command).not.toContain(SERVER_CONFIG_INCLUDE);
    expect(plan.mounts.some(({ target }) => target === NGINX_SERVER_CONFIG_TARGET)).toBe(false);
    expect(command).not.toContain("fastcgi_pass");
    expect(command).not.toContain("client_max_body_size");
    expectSharedErrorPagesInlineMounts(plan);
    expect(inlineFileFrom(plan, NGINX_DEFAULT_CONF_PATH)).toBe(NGINX_DEFAULT_CONF_CONTENT);
    expect(plan.dependsOn).toEqual([]);
  });

  test.each([undefined, "appserver"])(
    "includes a read-only server snippet with backend %s",
    async (backend) => {
      const plan = await composeNginxPlan({
        type: "nginx",
        image: "example/nginx:custom",
        configFiles: { server: "config/site.conf" },
        ...(backend === undefined ? {} : { backend }),
      });

      expect(plan.artifact).toEqual({ kind: "ref", ref: "example/nginx:custom" });
      expect(plan.mounts.filter(({ target }) => target === NGINX_SERVER_CONFIG_TARGET)).toEqual([
        expect.objectContaining({
          type: "bind",
          source: `${APP_ROOT}/config/site.conf`,
          relativeTo: "app",
          target: NGINX_SERVER_CONFIG_TARGET,
          readOnly: true,
        }),
      ]);
      const command = planCommandText(plan.command);
      expect(command.split(SERVER_CONFIG_INCLUDE)).toHaveLength(2);
      expect(command.indexOf(SERVER_CONFIG_INCLUDE)).toBeGreaterThan(command.indexOf("server {"));
      expect(command).toContain(`${SERVER_CONFIG_INCLUDE}\n}\n  include /etc/nginx/conf.d/*.conf;`);
      expect(command).toContain("error_page 404 /_lando/errors/404.html;");
      expect(command).toContain("location ~ /\\.(?!well-known(?:/|$))");
      const generatedLocation =
        backend === undefined ? "try_files $uri $uri/ =404;" : "fastcgi_pass appserver:9000;";
      expect(command.indexOf(generatedLocation)).toBeGreaterThan(-1);
      expect(command.indexOf(generatedLocation)).toBeLessThan(command.indexOf(SERVER_CONFIG_INCLUDE));
    },
  );

  test.each(["command", "entrypoint"] as const)(
    "rejects configFiles.server when %s replaces the launcher",
    async (field) => {
      await expect(
        composeNginxPlan({
          type: "nginx",
          [field]: ["nginx"],
          configFiles: { server: "site.conf" },
        }),
      ).rejects.toMatchObject({
        message: "nginx configFiles.server requires the generated launcher.",
        issues: [expect.objectContaining({ path: ["configFiles", "server"] })],
      });
    },
  );

  test.each([
    { mounts: [{ source: "./override.conf", target: NGINX_SERVER_CONFIG_TARGET }] },
    { mounts: [{ source: "./nginx", target: "/etc/nginx" }] },
    { appMount: { target: "/etc/nginx" } },
    { mounts: [{ source: "./nginx", target: `${NGINX_SERVER_CONFIG_TARGET}/nested` }] },
  ])("rejects configFiles.server with overlapping mount %j", async (overlap) => {
    await expect(
      composeNginxPlan({
        type: "nginx",
        configFiles: { server: "site.conf" },
        ...overlap,
      }),
    ).rejects.toMatchObject({
      message: `An authored mount overlaps ${NGINX_SERVER_CONFIG_TARGET}, where nginx loads configFiles.server.`,
      issues: [expect.objectContaining({ path: ["configFiles", "server"] })],
    });
  });

  test("serves the authored webroot when standalone", async () => {
    // Given / When: a standalone site under the public subdirectory.
    const plan = await composeNginxPlan({ type: "nginx", webroot: "public" });

    // Then: nginx serves that directory rather than the image's default root.
    expect(planCommandText(plan.command)).toContain('root "/app/public";');
    expect(plan.environment.LANDO_WEBROOT).toBe("/app/public");
  });

  test("moves the listener, endpoint, and healthcheck when port is authored", async () => {
    // Given / When: a standalone site listening on a non-default port.
    const plan = await composeNginxPlan({ type: "nginx", port: 8080 });

    // Then: all three port consumers agree.
    const command = planCommandText(plan.command);
    expect(command).toContain("listen 8080;");
    expect(command).not.toContain("listen 80;");
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 8080, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toEqual(tcpProbe(8080, 10));
  });

  test("omits the worker user directive when standalone runs as non-root", async () => {
    // Given / When: the image's nginx account owns the standalone process.
    const plan = await composeNginxPlan({ type: "nginx", user: "nginx", home: false, port: 8080 });

    // Then: the same writable launcher runs without a root-only directive.
    const command = planCommandText(plan.command);
    expect(plan.user).toBe("nginx");
    expect(command).toContain("nginx -c /tmp/lando-nginx.conf");
    expect(command).not.toContain("user nginx;");
  });

  test.each(["command", "entrypoint"] as const)(
    "opts out of the launcher when %s is authored",
    async (field) => {
      // Given / When: authored startup replaces Lando's standalone launcher.
      const authored = ["nginx", "-g", "daemon off;"];
      const plan = await composeNginxPlan({ type: "nginx", [field]: authored });

      // Then: image startup and its stock site remain the author's responsibility.
      expect(plan[field]).toEqual(authored);
      if (field === "entrypoint") expect(plan.command).toBeUndefined();
      expect(inlineMountFrom(plan, NGINX_DEFAULT_CONF_PATH)).toBeUndefined();
      expect(inlineMountFrom(plan, `${LANDO_ERROR_PAGE_DIR}/403.html`)).toBeUndefined();
      expect(inlineMountFrom(plan, `${LANDO_ERROR_PAGE_DIR}/404.html`)).toBeUndefined();
    },
  );

  test("plans a default nginx web service with app bind mount", async () => {
    const plan = await composeNginxPlan({ type: "nginx" });

    expect(plan.type).toBe("nginx");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "nginx:1.30-alpine" });
    expect(plan.environment).toMatchObject({
      LANDO: "ON",
      LANDO_APP_NAME: "myapp",
      LANDO_APP_KIND: "user",
      LANDO_APP_ROOT: "/app",
      LANDO_PROJECT: "myapp",
      LANDO_PROJECT_MOUNT: "/app",
      LANDO_SERVICE_API: "4",
      LANDO_SERVICE_NAME: "web",
      LANDO_SERVICE_TYPE: "nginx",
      LANDO_WEBROOT: "/app",
    });
    expect(plan.environment.APACHE_DOCUMENT_ROOT).toBeUndefined();
    expect(String(serviceAppMount(plan)?.source)).toBe(APP_ROOT);
    expect(String(serviceAppMount(plan)?.target)).toBe("/app");
    expect(serviceAppMount(plan)?.readOnly).toBe(false);
    expect(
      plan.mounts
        .filter((mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"))
        .map((mount) => String(mount.target)),
    ).toEqual([
      NGINX_DEFAULT_CONF_PATH,
      `${LANDO_ERROR_PAGE_DIR}/403.html`,
      `${LANDO_ERROR_PAGE_DIR}/404.html`,
    ]);
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 80, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck?.kind).toBe("tcp");
    expect(plan.healthcheck).toEqual(tcpProbe(80, 10));
  });

  test("replaces only default.conf with comment-only content and keeps authored conf.d drop-ins", async () => {
    const dropIn = "/etc/nginx/conf.d/zz-extra.conf";
    const plan = await composeNginxPlan({
      type: "nginx",
      mounts: [{ source: "./extra.conf", target: dropIn, readOnly: true }],
    });

    expect(inlineFileFrom(plan, NGINX_DEFAULT_CONF_PATH)).toBe(NGINX_DEFAULT_CONF_CONTENT);
    expect(
      NGINX_DEFAULT_CONF_CONTENT.trim()
        .split("\n")
        .every((line) => line.startsWith("#")),
    ).toBe(true);
    expect(inlineMountFrom(plan, dropIn)).toBeUndefined();
    expect(plan.mounts).toContainEqual(
      expect.objectContaining({ type: "bind", origin: "authored", target: dropIn }),
    );
    expect(planCommandText(plan.command)).toContain("include /etc/nginx/conf.d/*.conf;");
  });

  test("an authored mount at or above default.conf replaces Lando's default-site file", async () => {
    const exact = await composeNginxPlan({
      type: "nginx",
      mounts: [{ source: "./default.conf", target: NGINX_DEFAULT_CONF_PATH, readOnly: true }],
    });
    expect(inlineMountFrom(exact, NGINX_DEFAULT_CONF_PATH)).toBeUndefined();
    expect(exact.mounts).toContainEqual(
      expect.objectContaining({ type: "bind", origin: "authored", target: NGINX_DEFAULT_CONF_PATH }),
    );
    expectSharedErrorPagesInlineMounts(exact);

    const ancestor = await composeNginxPlan({
      type: "nginx",
      mounts: [{ source: "./conf.d", target: "/etc/nginx/conf.d", readOnly: true }],
    });
    expect(inlineMountFrom(ancestor, NGINX_DEFAULT_CONF_PATH)).toBeUndefined();
    expect(ancestor.mounts).toContainEqual(
      expect.objectContaining({ type: "bind", origin: "authored", target: "/etc/nginx/conf.d" }),
    );
    expectSharedErrorPagesInlineMounts(ancestor);
  });

  test("uses the authored service name in endpoint and lando env", async () => {
    const plan = await composeNginxPlan({ type: "nginx" }, "proxy");

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 80, protocol: "http", name: "proxy", primary: true },
    ]);
    expect(plan.environment).toMatchObject({
      LANDO_SERVICE_NAME: "proxy",
      LANDO_SERVICE_TYPE: "nginx",
      LANDO_WEBROOT: "/app",
      LANDO_APP_ROOT: "/app",
      LANDO_PROJECT_MOUNT: "/app",
    });
  });

  test("rejects LANDO_* env overrides", async () => {
    await expectRejectsToThrow(
      composeNginxPlan({ type: "nginx", environment: { LANDO_APP_NAME: "fake" } }),
      /reserved LANDO_\* keys.*LANDO_APP_NAME/,
    );
  });
});

describe("nginx PHP FastCGI preset", () => {
  test("fronts a named FPM backend on port 9000", async () => {
    const plan = await composeNginxPlan({
      type: "nginx",
      backend: "appserver",
      webroot: "/app/web",
    });

    const command = planCommandText(plan.command);
    expect(command).toContain("fastcgi_pass appserver:9000");
    const hiddenLocation = "location ~ /\\.(?!well-known(?:/|$)) {";
    expect(command).toContain(hiddenLocation);
    expect(command.indexOf(hiddenLocation)).toBeLessThan(command.indexOf("location ~ [^/]\\.php(/|$)"));
    expect(command.indexOf(hiddenLocation)).toBeLessThan(command.indexOf("location ~* \\.php(/|$)"));
    expect(command).toContain("absolute_redirect off;");
    expect(command).toContain("access_log /dev/stdout main;");
    expect(command).toContain("error_log /dev/stderr notice;");
    expect(command).toContain(
      "map $http_x_forwarded_proto $lando_fastcgi_https {\n  default $https;\n  https on;\n}",
    );
    expect(command.indexOf("map $http_x_forwarded_proto")).toBeLessThan(command.indexOf("server {"));
    expect(command).toContain(
      "include /etc/nginx/fastcgi_params;\n    fastcgi_param HTTPS $lando_fastcgi_https if_not_empty;",
    );
    expect(command).toContain("location ~* \\.php(/|$) {\n    return 403;\n  }");
    expect(command.indexOf("location ~* \\.php(/|$)")).toBeGreaterThan(
      command.indexOf("fastcgi_index index.php;"),
    );
    expect(command).toContain("root /app/web");
    expect(command).not.toContain("location ~* ^/");
    expectPhpFpmPathInfoWire(command);
    expectSharedErrorPagesInlineMounts(plan);
    expect(inlineFileFrom(plan, NGINX_DEFAULT_CONF_PATH)).toBe(NGINX_DEFAULT_CONF_CONTENT);
    expect(command).toContain("alias /usr/share/lando/errors/;");
    expect(command).toContain("error_page 403 /_lando/errors/403.html;");
    expect(command).toContain("error_page 404 /_lando/errors/404.html;");
    expect(command).not.toContain("fastcgi_intercept_errors");
    expect(plan.dependsOn).toEqual([
      { service: ServiceName.make("appserver"), condition: "service_healthy", required: true },
    ]);
  });

  test("projects the router's public scheme and port to PHP after the stock FastCGI include", async () => {
    const plan = await composeNginxPlan({ type: "nginx", backend: "appserver", webroot: "/app/web" });
    const command = planCommandText(plan.command);

    // The direct-request fallbacks stay nginx's own scheme and listener port.
    expect(command).toContain(
      ["map $http_x_forwarded_proto $lando_fastcgi_https {", "  default $https;", "  https on;", "}"].join(
        "\n",
      ),
    );
    expect(command).toContain(
      [
        "map $http_x_forwarded_proto $lando_fastcgi_scheme {",
        "  default $scheme;",
        "  http http;",
        "  https https;",
        "}",
      ].join("\n"),
    );
    expect(command).toContain(
      [
        "map $http_x_forwarded_proto $lando_fastcgi_fallback_port {",
        "  default $server_port;",
        "  http 80;",
        "  https 443;",
        "}",
      ].join("\n"),
    );

    // Only a valid decimal 1..65535 without a leading zero overrides the fallback.
    const portMap =
      /map \$http_x_forwarded_port \$lando_fastcgi_port \{\n {2}default \$lando_fastcgi_fallback_port;\n {2}"~([^"]+)" \$http_x_forwarded_port;\n\}/u.exec(
        command,
      );
    expect(portMap).not.toBeNull();
    const validPort = new RegExp(portMap?.[1] ?? "(?!) ", "u");
    for (const port of ["1", "80", "443", "8080", "8443", "65535"]) {
      expect(validPort.test(port), port).toBe(true);
    }
    for (const port of [
      "",
      "0",
      "00",
      "080",
      "65536",
      "99999",
      "443,8443",
      "443 8443",
      " 443",
      "443 ",
      "https",
      "-1",
      "+443",
    ]) {
      expect(validPort.test(port), port).toBe(false);
    }

    // After the stock include so each assignment wins, with PATH_INFO last.
    const include = command.indexOf("include /etc/nginx/fastcgi_params;");
    for (const param of [
      "fastcgi_param HTTPS $lando_fastcgi_https if_not_empty;",
      "fastcgi_param REQUEST_SCHEME $lando_fastcgi_scheme;",
      "fastcgi_param SERVER_PORT $lando_fastcgi_port;",
      "fastcgi_param SERVER_NAME $host;",
      "fastcgi_param PATH_INFO $fastcgi_path_info;",
    ]) {
      expect(command.indexOf(param), param).toBeGreaterThan(include);
    }
    expect(command.indexOf("fastcgi_param HTTPS")).toBeLessThan(
      command.indexOf("fastcgi_param REQUEST_SCHEME"),
    );
    expect(command.indexOf("fastcgi_param REQUEST_SCHEME")).toBeLessThan(
      command.indexOf("fastcgi_param SERVER_PORT"),
    );
    expect(command.indexOf("fastcgi_param SERVER_PORT")).toBeLessThan(
      command.indexOf("fastcgi_param PATH_INFO"),
    );
  });

  test("starts a non-root FastCGI front without writing into the image config tree", async () => {
    // Given / When: an identity the nginx image ships, with home persistence
    // declined so the planned user is the only thing under test.
    const plan = await composeNginxPlan({
      type: "nginx",
      backend: "appserver",
      webroot: "/app/web",
      user: "nginx",
      home: false,
    });

    // Then: the planned user reaches the container and the launcher writes only
    // where that user can write, pointing nginx at that file explicitly.
    expect(plan.user).toBe("nginx");
    expect(plan.command?.slice(0, 2)).toEqual(["sh", "-c"]);
    const script = String(plan.command?.[2] ?? "");
    expect(script).toContain("exec nginx -c /tmp/lando-nginx.conf -g 'daemon off;'");
    expect(script).toContain("pid /tmp/lando-nginx.pid;");
    expect(script).toContain("fastcgi_temp_path /tmp/lando-nginx-fastcgi;");
    expect(script).toContain("fastcgi_pass appserver:9000");
    expect(script).toContain("include /etc/nginx/fastcgi_params;");
    expectPhpFpmPathInfoWire(script);
    expect(script).not.toContain("/etc/nginx/conf.d/default.conf");
    expect(script).not.toContain("user nginx;");
    expect([...script.matchAll(/>\s*(\S+)/gu)].map((match) => match[1])).toEqual(["/tmp/lando-nginx.conf"]);
  });

  test("leaves the request-body limit to PHP for every request the server receives", async () => {
    // Given / When: nginx fronts a PHP-FPM backend with the generated config.
    const plan = await composeNginxPlan({ type: "nginx", backend: "appserver", webroot: "/app/web" });

    // Then: nginx imposes no body cap of its own, so a large upload reaches PHP.
    expectServerScopeUnlimitedBody(planCommandText(plan.command));
  });

  test.each(["command", "entrypoint"] as const)(
    "adds no request-body directive when %s is authored",
    async (field) => {
      // Given / When: authored startup replaces the generated FastCGI launcher.
      const plan = await composeNginxPlan({
        type: "nginx",
        backend: "appserver",
        [field]: ["nginx", "-g", "daemon off;"],
      });

      // Then: the author's nginx configuration stays untouched.
      expect(JSON.stringify([plan.command, plan.entrypoint])).not.toContain("client_max_body_size");
    },
  );

  test("denies PHP under authored uploadDirs inside the FastCGI location", async () => {
    const plan = await composeNginxPlan({
      type: "nginx",
      backend: "appserver",
      webroot: "/app/web",
      uploadDirs: ["sites/*/files", "uploads"],
    });

    const command = planCommandText(plan.command);
    expectUploadDirGuard(command, ["sites/*/files", "uploads"]);
    expectPhpFpmPathInfoWire(command);
  });
});

describe("nginx PHP FPM app-feature wire", () => {
  const unusedMutators = {
    addEnv: () => undefined,
    addExtension: () => undefined,
    addMount: () => undefined,
    setAppMount: () => undefined,
    addBuildStep: () => undefined,
    addStorage: () => undefined,
    addDependency: () => undefined,
    addHostAlias: () => undefined,
    setHealthcheck: () => undefined,
    setReadiness: () => undefined,
    setCerts: () => undefined,
    setEntrypoint: () => undefined,
    setArtifact: () => undefined,
    setInit: () => undefined,
    setUser: () => undefined,
    setWorkingDirectory: () => undefined,
    setDocumentRoot: () => undefined,
  } satisfies Omit<AppFeatureServiceMutators, "service" | "setCommand">;

  const viewOf = (input: {
    readonly serviceName: string;
    readonly serviceType: string;
    readonly backend?: string;
    readonly port?: number;
    readonly via?: string;
    readonly webroot?: string;
    readonly command?: ReadonlyArray<string>;
    readonly user?: string;
    readonly uploadDirs?: ReadonlyArray<string>;
    readonly serverConfig?: string;
  }): AppFeatureServiceView => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: {
        [input.serviceName]: {
          type: input.serviceType,
          ...(input.backend === undefined ? {} : { backend: input.backend }),
          ...(input.port === undefined ? {} : { port: input.port }),
          ...(input.via === undefined ? {} : { via: input.via }),
          ...(input.webroot === undefined ? {} : { webroot: input.webroot }),
          ...(input.command === undefined ? {} : { command: input.command }),
          ...(input.user === undefined ? {} : { user: input.user, home: false }),
          ...(input.uploadDirs === undefined ? {} : { uploadDirs: input.uploadDirs }),
          ...(input.serverConfig === undefined ? {} : { configFiles: { server: input.serverConfig } }),
        },
      },
    });
    const service = landofile.services?.[ServiceName.make(input.serviceName)];
    if (service === undefined) throw new Error(`${input.serviceName} service missing`);
    return {
      serviceName: input.serviceName,
      serviceType: input.serviceType,
      base: "lando",
      primary: false,
      featureIds: [],
      normalizedConfig: service,
    };
  };

  const applyWire = (views: ReadonlyArray<AppFeatureServiceView>) => {
    const commands = new Map<string, ReadonlyArray<string> | string | undefined>();
    const mutatorsFor = (view: AppFeatureServiceView): AppFeatureServiceMutators => ({
      service: view,
      setCommand: (command) => {
        commands.set(view.serviceName, command);
      },
      ...unusedMutators,
    });
    const context: AppFeatureContext = {
      featureId: nginxPhpFpmWireFeature.id,
      appName: "myapp",
      appRoot: APP_ROOT,
      config: {},
      selected: views,
      forEachMutable: (mutate) => {
        for (const view of views) if (view.serviceType === "nginx") mutate(mutatorsFor(view));
      },
      select: (name) => {
        const view = views.find((candidate) => candidate.serviceName === name);
        return view === undefined ? undefined : mutatorsFor(view);
      },
      addClonedService: () => undefined,
    };
    return { context, commands };
  };

  const commandText = (command: ReadonlyArray<string> | string | undefined): string =>
    Array.isArray(command) ? command.join(" ") : typeof command === "string" ? command : "";

  test("FastCGI upstream uses the PHP FPM service's authored port", async () => {
    const { context, commands } = applyWire([
      viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "fpm", port: 9070 }),
      viewOf({ serviceName: "edge", serviceType: "nginx", backend: "appserver", webroot: "web" }),
    ]);

    await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

    expect(commandText(commands.get("edge"))).toContain("fastcgi_pass appserver:9070");
    expect(commandText(commands.get("edge"))).toContain("root /app/web");
    expect(commandText(commands.get("edge"))).toContain("error_page 404 /_lando/errors/404.html;");
    expect(commandText(commands.get("edge"))).not.toContain("fastcgi_intercept_errors");
    expectPhpFpmPathInfoWire(commandText(commands.get("edge")));
    expect(commandText(commands.get("edge"))).not.toContain("location ~* ^/");
    expect(commands.get("appserver")).toBeUndefined();
  });

  test("wired FastCGI keeps configFiles.server when setting the upstream port", async () => {
    const { context, commands } = applyWire([
      viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "fpm", port: 9070 }),
      viewOf({ serviceName: "edge", serviceType: "nginx", backend: "appserver", serverConfig: "site.conf" }),
    ]);

    await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

    const command = commandText(commands.get("edge"));
    expect(command).toContain("fastcgi_pass appserver:9070;");
    expect(command.split(SERVER_CONFIG_INCLUDE)).toHaveLength(2);
  });

  test("wired FastCGI command leaves the request-body limit to PHP", async () => {
    const { context, commands } = applyWire([
      viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "fpm" }),
      viewOf({ serviceName: "edge", serviceType: "nginx", backend: "appserver" }),
    ]);

    await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

    expectServerScopeUnlimitedBody(commandText(commands.get("edge")));
  });

  test("wired FastCGI command denies authored uploadDirs inside the PHP location", async () => {
    const { context, commands } = applyWire([
      viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "fpm", port: 9070 }),
      viewOf({
        serviceName: "edge",
        serviceType: "nginx",
        backend: "appserver",
        webroot: "web",
        uploadDirs: ["sites/*/files"],
      }),
    ]);

    await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

    const command = commandText(commands.get("edge"));
    expectUploadDirGuard(command);
    expectPhpFpmPathInfoWire(command);
  });

  test.each([{ uploadDirs: undefined }, { uploadDirs: [] }])(
    "wired FastCGI omits upload protection for %j",
    async ({ uploadDirs }) => {
      const { context, commands } = applyWire([
        viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "fpm" }),
        viewOf({
          serviceName: "edge",
          serviceType: "nginx",
          backend: "appserver",
          ...(uploadDirs === undefined ? {} : { uploadDirs }),
        }),
      ]);

      await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

      expect(commandText(commands.get("edge"))).not.toContain("if ($fastcgi_script_name ~*");
    },
  );

  test("wired FastCGI command carries PATH_INFO after fastcgi_params and 404s a missing script file", async () => {
    const { context, commands } = applyWire([
      viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "fpm" }),
      viewOf({ serviceName: "edge", serviceType: "nginx", backend: "appserver" }),
    ]);

    await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

    // `/uploads/x.phar/y.php` matches the widened PHP location, then `!-f` 404s
    // because `y.php` is not a real file. The shared wire does not deny /uploads.
    expectPhpFpmPathInfoWire(commandText(commands.get("edge")));
  });

  test("FastCGI upstream stays on 9000 when the PHP FPM service omits port", async () => {
    const { context, commands } = applyWire([
      viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "fpm" }),
      viewOf({ serviceName: "edge", serviceType: "nginx", backend: "appserver" }),
    ]);

    await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

    expect(commandText(commands.get("edge"))).toContain("fastcgi_pass appserver:9000");
  });

  test("the wired FastCGI command honours the edge service's planned user", async () => {
    const { context, commands } = applyWire([
      viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "fpm", port: 9070 }),
      viewOf({ serviceName: "edge", serviceType: "nginx", backend: "appserver", user: "nginx" }),
    ]);

    await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

    const script = commandText(commands.get("edge"));
    expect(script).toContain("nginx -c /tmp/lando-nginx.conf");
    expect(script).not.toContain("user nginx;");
    expect(script).not.toContain("/etc/nginx/conf.d/default.conf");
  });

  test("does not rewrite when the backend is not via fpm", async () => {
    const { context, commands } = applyWire([
      viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "apache", port: 8080 }),
      viewOf({ serviceName: "edge", serviceType: "nginx", backend: "appserver" }),
    ]);

    await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

    expect(commands.get("edge")).toBeUndefined();
  });

  test("does not rewrite an authored nginx command", async () => {
    const { context, commands } = applyWire([
      viewOf({ serviceName: "appserver", serviceType: "php:8.3", via: "fpm", port: 9070 }),
      viewOf({
        serviceName: "edge",
        serviceType: "nginx",
        backend: "appserver",
        command: ["nginx", "-g", "daemon off;"],
      }),
    ]);

    await Effect.runPromise(nginxPhpFpmWireFeature.apply(context));

    expect(commands.get("edge")).toBeUndefined();
  });
});

describe("uploadDirs glob translation", () => {
  test("defensive interpolation validation identifies the invalid list entry", () => {
    try {
      ["uploads", "files; injected"].map(uploadDirRegex);
      throw new Error("Expected unsafe interpolation rejection");
    } catch (error) {
      if (!(error instanceof ServiceConfigIssue)) throw error;
      expect(error.path).toEqual(["uploadDirs", 1]);
      expect(error.suggestion).toBeDefined();
    }
  });
  test("escapes dots and limits each * to characters within one path segment", () => {
    expect(uploadDirRegex("sites/*/files")).toBe("sites/[^/]*/files");
    expect(uploadDirRegex("uploads")).toBe("uploads");
    expect(uploadDirRegex("sites/default.files")).toBe("sites/default\\.files");
  });

  test.each(["uploads", "uploads-old"])("uploads* protects %s itself", (directory) => {
    const deny = new RegExp(`^/${uploadDirRegex("uploads*")}/`, "i");
    expect(deny.test(`/${directory}/payload.PHP/extra`)).toBe(true);
    expect(deny.test("/uploads/other/payload.php")).toBe(true);
    expect(deny.test("/other/uploads/payload.php")).toBe(false);
  });

  test.each([{ uploadDirs: undefined }, { uploadDirs: [] }])(
    "omits the guard when uploadDirs is %j",
    async ({ uploadDirs }) => {
      const plan = await composeNginxPlan({
        type: "nginx",
        backend: "appserver",
        ...(uploadDirs === undefined ? {} : { uploadDirs }),
      });
      expect(planCommandText(plan.command)).not.toContain("if ($fastcgi_script_name ~*");
    },
  );

  test.each([
    "files; } location / {",
    "sites/**/files",
    "files;x",
    "files#x",
    "files\nx",
    "files\rx",
    "fïles",
    "files%x",
    "files,x",
    "files~x",
    "files=x",
    "files@x",
    "files!x",
    "files&x",
    "files:x",
    "files<x",
    "files`x",
    ".",
    "a/./b",
    "a//b",
    "*",
  ])("rejects %j instead of interpolating it", (path) => {
    expect(() => uploadDirRegex(path)).toThrow(/uploadDirs path is not a safe webroot-relative directory/);
  });
});

import { serviceAppMount } from "@lando/sdk/schema";
