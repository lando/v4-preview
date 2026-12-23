import { renderHttpStatusPage } from "@lando/container-runtime/http-status-page";
import { ROUTE_PRIORITY_DIAGNOSTIC } from "@lando/sdk/schema";
import { Effect } from "effect";

import { entryPointsYaml } from "./entrypoints.ts";
import { dynamicConfigDir, fallbackConfigFile } from "./proxy-paths.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";

export const TRAEFIK_DIAGNOSTICS_ID = "traefik-diagnostics" as const;
export const TRAEFIK_DIAGNOSTICS_HOSTNAME = `${TRAEFIK_DIAGNOSTICS_ID}.global.internal` as const;
export const TRAEFIK_DIAGNOSTICS_PORT = 8080;
export const TRAEFIK_DIAGNOSTICS_CONTAINER_DIR = "/tmp/lando-traefik-diagnostics" as const;

// An Accept parameter value may be an RFC 9110 quoted-string, where commas,
// semicolons, and backslash-escaped quotes are literal text rather than list
// or parameter boundaries. Every step through a media range therefore consumes
// either one unquoted non-comma byte or one complete quoted-string.
const QUOTED_STRING = String.raw`"(?:[^"\\]|\\.)*"`;
const RANGE_UNIT = String.raw`(?:[^,"]|${QUOTED_STRING})`;
// Matches `$request_method:$http_accept` when some text/html range carries a
// positive weight: no `;q=0` (optionally `0.000`) terminates that range.
const HTML_ACCEPT_PATTERN = String.raw`^(?:GET|HEAD):(?:${RANGE_UNIT}+,)*\s*text/html(?=[\s;,]|$)(?!${RANGE_UNIT}*;\s*q\s*=\s*0(?:\.0*)?\s*(?:;|,|$))${RANGE_UNIT}*(?:,|$)`;

export const renderTraefikDiagnosticHtml = (): string => renderHttpStatusPage("proxy-404");

export const renderTraefikDiagnosticNginxConfig = (): string =>
  [
    "worker_processes auto;",
    `pid ${TRAEFIK_DIAGNOSTICS_CONTAINER_DIR}/nginx.pid;`,
    "error_log /dev/stderr notice;",
    "events { worker_connections 1024; }",
    "http {",
    ...["client_body", "proxy", "fastcgi", "uwsgi", "scgi"].map(
      (kind) => `  ${kind}_temp_path ${TRAEFIK_DIAGNOSTICS_CONTAINER_DIR}/${kind}_temp;`,
    ),
    "  access_log /dev/stdout;",
    "  include /etc/nginx/mime.types;",
    '  map "$request_method:$http_accept" $lando_error_uri {',
    "    default /_lando/404.txt;",
    `    "~*${HTML_ACCEPT_PATTERN.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}" /_lando/404.html;`,
    "  }",
    "  server {",
    `    listen ${TRAEFIK_DIAGNOSTICS_PORT} default_server;`,
    "    server_name _;",
    "    charset utf-8;",
    "    add_header X-Lando-Router no-route always;",
    "    error_page 404 =404 $lando_error_uri;",
    "    location / { return 404; }",
    "    location = /_lando/404.html {",
    "      internal;",
    `      alias ${TRAEFIK_DIAGNOSTICS_CONTAINER_DIR}/404.html;`,
    "    }",
    "    location = /_lando/404.txt {",
    "      internal;",
    '      default_type "text/plain; charset=utf-8";',
    '      return 404 "404 page not found\\n";',
    "    }",
    "  }",
    "}",
    "",
  ].join("\n");

export const renderTraefikFallbackConfig = (): string =>
  [
    "http:",
    "  routers:",
    "    lando-fallback-http:",
    `      rule: ${JSON.stringify('PathPrefix("/")')}`,
    `      entryPoints: ${entryPointsYaml("http")}`,
    `      priority: ${ROUTE_PRIORITY_DIAGNOSTIC}`,
    `      service: ${TRAEFIK_DIAGNOSTICS_ID}`,
    "    lando-fallback-https:",
    `      rule: ${JSON.stringify('PathPrefix("/")')}`,
    `      entryPoints: ${entryPointsYaml("https")}`,
    `      priority: ${ROUTE_PRIORITY_DIAGNOSTIC}`,
    `      service: ${TRAEFIK_DIAGNOSTICS_ID}`,
    "      tls: {}",
    "  services:",
    `    ${TRAEFIK_DIAGNOSTICS_ID}:`,
    "      loadBalancer:",
    "        servers:",
    `          - url: http://${TRAEFIK_DIAGNOSTICS_HOSTNAME}:${TRAEFIK_DIAGNOSTICS_PORT}`,
    "",
  ].join("\n");

export const ensureFallbackFile = Effect.fn("TraefikRouter.ensureFallbackFile")(function* (
  dependencies: TraefikProxyDependencies,
) {
  const file = fallbackConfigFile(dependencies.paths);
  const content = renderTraefikFallbackConfig();
  if (yield* dependencies.fileSystem.exists(file)) {
    if ((yield* dependencies.fileSystem.readText(file)) === content) return;
  }
  yield* dependencies.fileSystem.mkdir(dynamicConfigDir(dependencies.paths));
  yield* dependencies.fileSystem.writeAtomic(file, content);
});
