import {
  AbsolutePath,
  type LogSource,
  LogSourceId,
  type ServiceConfig,
  ServiceName,
  mountTargetCovers,
} from "@lando/sdk/schema";
import type {
  AppFeatureContext,
  AppFeatureDefinition,
  AppFeatureServiceView,
  ServiceFeatureContext,
  ServiceFeatureDefinition,
  ServiceType,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { UNSUPPORTED_LAUNCHER_EXTRA_ARGS_REMEDIATION } from "./_extra-args.ts";
import {
  ServiceConfigIssue,
  serviceFeatureApply,
  serviceFeatureValidateEffective,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import { addInlineFileMounts, authorMountsOver } from "./_inline-mounts.ts";
import { launcherAuthority, primaryPortSelector, servicePortEndpoints } from "./_port-helpers.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";
import { tcpProbe } from "./_tcp-probe.ts";
import { addConfigFileMount } from "./_volume-helpers.ts";
import { resolveWebroot } from "./_webroot.ts";
import { NGINX_DEFAULT_IMAGE } from "./default-images.ts";
import { landoErrorPageFiles, nginxErrorPageConfigLines } from "./http-errors.ts";
import { nginxHiddenPathConfigLines } from "./http-hidden-paths.ts";
import {
  NGINX_SERVER_CONFIG_TARGET,
  nginxDefaultSiteFile,
  nginxLauncherCommand,
  nginxServerConfigLines,
  stockNginxIdentity,
  stockNginxLauncherOptions,
} from "./nginx-config.ts";
import { PHP_FPM_PORT, phpListenPort } from "./php-via.ts";
import { defaultNginxStaticCommand } from "./static.ts";
import { uploadDirRegex, uploadDirWarnings } from "./upload-dirs.ts";

export const NGINX_LISTENER = {
  port: 80,
  daemon: "nginx",
  when: "All nginx services",
  launcher: { setting: (port: number) => `listen ${port};` },
} as const;
const selectPort = primaryPortSelector(NGINX_LISTENER);
export const APP_MOUNT_TARGET = "/app";

const usesGeneratedLauncher = (service: ServiceConfig): boolean =>
  service.command === undefined && service.entrypoint === undefined;

const hasServerConfig = (service: ServiceConfig): boolean => service.configFiles?.server !== undefined;

const hasServerConfigMountCollision = (ctx: ServiceFeatureContext): boolean => {
  const target = NGINX_SERVER_CONFIG_TARGET;
  const { appMount } = ctx.normalizedConfig;
  return (
    authorMountsOver(ctx, target) ||
    ctx.authoredMounts.some((mount) => mountTargetCovers(target, mount.target)) ||
    (typeof appMount === "object" && mountTargetCovers(target, appMount.target))
  );
};

const NGINX_CONSOLE_SOURCES: ReadonlyArray<LogSource> = [
  { id: LogSourceId.make("access"), label: "nginx access log", stream: "stdout", strategy: "console" },
  { id: LogSourceId.make("error"), label: "nginx error log", stream: "stderr", strategy: "console" },
];

// Authored startup bypasses our configuration and may still write the image's log files.
const NGINX_REDIRECT_SOURCES: ReadonlyArray<LogSource> = [
  {
    id: LogSourceId.make("access"),
    label: "nginx access log",
    path: AbsolutePath.make("/var/log/nginx/access.log"),
    stream: "stdout",
    strategy: "redirect",
    required: false,
    timestamps: false,
  },
  {
    id: LogSourceId.make("error"),
    label: "nginx error log",
    path: AbsolutePath.make("/var/log/nginx/error.log"),
    stream: "stderr",
    strategy: "redirect",
    required: false,
    timestamps: false,
  },
];

export const NGINX_FEATURE_ID = "service-lando.nginx" as const;
export const NGINX_FEATURE_PRIORITY = 600;
export const NGINX_PHP_FPM_WIRE_FEATURE_ID = "service-lando.nginx.php-fpm.wire" as const;

const phpFastcgiCommand = (
  service: ServiceConfig,
  backend: string,
  webroot: string,
  ports: { readonly listen: number; readonly fpm: number },
): ReadonlyArray<string> => {
  const uploadDirs = service.uploadDirs ?? [];
  return nginxLauncherCommand({
    user: service.user,
    httpBlock: [
      "map $http_x_forwarded_proto $lando_fastcgi_https {",
      "  default $https;",
      "  https on;",
      "}",
      // The router replaces untrusted X-Forwarded-* headers; direct requests keep
      // nginx's own scheme and listener port.
      "map $http_x_forwarded_proto $lando_fastcgi_scheme {",
      "  default $scheme;",
      "  http http;",
      "  https https;",
      "}",
      "map $http_x_forwarded_proto $lando_fastcgi_fallback_port {",
      "  default $server_port;",
      "  http 80;",
      "  https 443;",
      "}",
      "map $http_x_forwarded_port $lando_fastcgi_port {",
      "  default $lando_fastcgi_fallback_port;",
      // 1..65535 with no leading zero; anything else keeps the fallback.
      '  "~^(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])$" $http_x_forwarded_port;',
      "}",
      "server {",
      `  listen ${String(ports.listen)};`,
      `  root ${webroot};`,
      "  index index.php index.html;",
      // PHP's post_max_size/upload_max_filesize decide. Server scope covers
      // front-controller requests that enter via `location /`; http scope would
      // duplicate a user's `conf.d/*.conf` drop-in and fail nginx startup.
      "  client_max_body_size 0;",
      ...nginxErrorPageConfigLines(),
      ...nginxHiddenPathConfigLines(),
      "  location / {",
      "    try_files $uri $uri/ /index.php?$query_string;",
      "  }",
      // Widen beyond `\\.php$` so `/script.php/extra` enters FastCGI (RFC 3875 PATH_INFO).
      "  location ~ [^/]\\.php(/|$) {",
      // Non-greedy: the first `.php` is the script. A greedy `.+\\.php` lets a
      // later `.php` in the extra path win and run the wrong file.
      "    fastcgi_split_path_info ^(.+?\\.php)(/.*)$;",
      // Decide on the same variable FastCGI executes, avoiding URI-regex drift
      // such as the %0A newline bypass.
      ...(uploadDirs.length === 0
        ? []
        : [
            `    if ($fastcgi_script_name ~* "^/(?:${uploadDirs.map(uploadDirRegex).join("|")})/") { return 403; }`,
          ]),
      "    if (!-f $document_root$fastcgi_script_name) { return 404; }",
      `    fastcgi_pass ${backend}:${String(ports.fpm)};`,
      "    fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;",
      // Absolute: `-c` makes the config file's own directory nginx's
      // configuration prefix, so a bare name would resolve under `/tmp`.
      "    include /etc/nginx/fastcgi_params;",
      // FPM keeps the last HTTPS parameter, overriding the include's direct-connection value.
      "    fastcgi_param HTTPS $lando_fastcgi_https if_not_empty;",
      // After the stock include so the public-variable assignments win. The
      // generated server has no server_name, so SERVER_NAME follows the request
      // host the way Apache's does.
      "    fastcgi_param REQUEST_SCHEME $lando_fastcgi_scheme;",
      "    fastcgi_param SERVER_PORT $lando_fastcgi_port;",
      "    fastcgi_param SERVER_NAME $host;",
      // After the include so this assignment wins. PATH_TRANSLATED is omitted
      // on purpose: setting it can make the extra path look like the script
      // and break Apache-via PATH_INFO parity.
      "    fastcgi_param PATH_INFO $fastcgi_path_info;",
      "    fastcgi_index index.php;",
      "  }",
      // Lowercase PHP matched above; deny the remaining variants instead of serving source.
      "  location ~* \\.php(/|$) {",
      "    return 403;",
      "  }",
      ...nginxServerConfigLines(hasServerConfig(service)),
      "}",
    ],
  });
};

const applyNginxFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  const port = selectPort(service);
  const webroot = resolveWebroot("nginx", service.webroot, service.appMount);
  const backend = service.backend?.trim() ?? "";

  ctx.setArtifact({ kind: "ref", ref: service.image ?? NGINX_DEFAULT_IMAGE });
  applyAuthoredProcessFields(ctx, ["user"]);
  ctx.setHealthcheck(tcpProbe(port, 10));

  if (backend.length > 0) {
    ctx.addDependency({
      service: ServiceName.make(backend),
      condition: "service_healthy",
      required: true,
    });
  }
  if (usesGeneratedLauncher(service)) {
    if (hasServerConfig(service) && hasServerConfigMountCollision(ctx)) {
      throw new ServiceConfigIssue(
        ["configFiles", "server"],
        `An authored mount overlaps ${NGINX_SERVER_CONFIG_TARGET}, where nginx loads configFiles.server.`,
        {
          reason: "settings.reserved-mount",
          suggestion: "Remove the overlapping mount or remove configFiles.server.",
        },
      );
    }
    addConfigFileMount(ctx, "server", NGINX_SERVER_CONFIG_TARGET);
    addInlineFileMounts(ctx, [...landoErrorPageFiles(), nginxDefaultSiteFile]);
    ctx.setCommand(
      backend.length > 0
        ? phpFastcgiCommand(service, backend, webroot, { listen: port, fpm: PHP_FPM_PORT })
        : defaultNginxStaticCommand(webroot, port, service.user, hasServerConfig(service)),
      stockNginxLauncherOptions,
    );
  } else {
    ctx.setListenerAuthority(launcherAuthority(NGINX_LISTENER, port));
  }

  applyAuthoredProcessFields(ctx, ["command", "entrypoint"]);
};

export const nginxServiceFeature: ServiceFeatureDefinition = {
  id: NGINX_FEATURE_ID,
  schema: Schema.Unknown,
  priority: NGINX_FEATURE_PRIORITY,
  validateEffective: serviceFeatureValidateEffective(NGINX_FEATURE_ID, (ctx) => {
    const service = ctx.normalizedConfig;
    const webroot = resolveWebroot("nginx", service.webroot, service.appMount);
    const handledServiceFields = ["webroot", "configFiles.server"] as const;
    return usesGeneratedLauncher(service) && service.backend?.trim()
      ? {
          handledServiceFields: [...handledServiceFields, "uploadDirs"],
          warnings: uploadDirWarnings(service, webroot),
        }
      : { handledServiceFields };
  }),
  declareEndpoints: (ctx) =>
    Effect.sync(() =>
      servicePortEndpoints(ctx, {
        port: selectPort(ctx.normalizedConfig),
        protocol: "http",
      }),
    ),
  apply: serviceFeatureApply(NGINX_FEATURE_ID, "service-lando.nginx failed to apply", applyNginxFeature),
};

const isPhpFpm = (view: AppFeatureServiceView): boolean =>
  view.serviceType.startsWith("php:") && view.normalizedConfig.via === "fpm";

const applyNginxPhpFpmWire = (ctx: AppFeatureContext): void => {
  const fpmPortByService = new Map<string, number>();
  for (const view of ctx.selected) {
    if (!isPhpFpm(view)) continue;
    fpmPortByService.set(view.serviceName, phpListenPort("fpm", view.normalizedConfig.port));
  }

  ctx.forEachMutable((mutator) => {
    const service = mutator.service.normalizedConfig;
    if (!usesGeneratedLauncher(service)) return;
    const backend = service.backend?.trim() ?? "";
    if (backend.length === 0) return;
    const fpm = fpmPortByService.get(backend);
    if (fpm === undefined) return;
    const listen = selectPort(service);
    const webroot = resolveWebroot("nginx", service.webroot, service.appMount);
    mutator.setCommand(
      phpFastcgiCommand(service, backend, webroot, { listen, fpm }),
      stockNginxLauncherOptions,
    );
  });
};

export const nginxPhpFpmWireFeature: AppFeatureDefinition = {
  id: NGINX_PHP_FPM_WIRE_FEATURE_ID,
  priority: 100,
  activatedBy: { services: { type: "nginx" } },
  // Selection stays broad: backends are read from any php:* FPM service,
  // including types that do not carry the PHP feature. Writes land on
  // nginx only.
  mutates: { types: ["nginx"] },
  apply: (ctx) => Effect.sync(() => applyNginxPhpFpmWire(ctx)),
};

const normalizedService = (service: ServiceConfig): ServiceConfig => ({
  ...service,
  type: "nginx",
});

export const nginxServiceType: ServiceType = {
  id: "nginx",
  name: "nginx",
  base: "lando",
  plannedPort: selectPort,
  extraArgsRemediation: UNSUPPORTED_LAUNCHER_EXTRA_ARGS_REMEDIATION(
    "nginx",
    "Put flags in command: or configure the generated server block through type settings.",
  ),
  artifacts: { default: NGINX_DEFAULT_IMAGE },
  identity: stockNginxIdentity,
  schema: Schema.Unknown,
  resolve: (input) =>
    serviceTypeResolve("nginx", "Failed to resolve nginx", () => {
      if (hasServerConfig(input.service) && !usesGeneratedLauncher(input.service)) {
        throw new ServiceConfigIssue(
          ["configFiles", "server"],
          "nginx configFiles.server requires the generated launcher.",
          "Remove command and entrypoint, or mount and include the file from your own nginx configuration.",
        );
      }
      const webroot = resolveWebroot("nginx", input.service.webroot, input.service.appMount);
      return {
        base: "lando" as const,
        normalizedConfig: normalizedService(input.service),
        logSources: usesGeneratedLauncher(input.service) ? NGINX_CONSOLE_SOURCES : NGINX_REDIRECT_SOURCES,
        features: [
          { id: NGINX_FEATURE_ID },
          {
            id: "lando.env",
            config: {
              webroot,
            },
          },
          {
            id: "lando.app-mount",
            config: { target: APP_MOUNT_TARGET, documentRoot: webroot },
          },
        ],
      };
    }),
};
