/**
 * Bundled Traefik global service (`globalServices:` → provider-neutral `ServiceConfig`).
 *
 * Routing uses Traefik's file provider, not the Docker provider: Lando must not
 * require socket access or label injection on per-app containers. Static flags
 * enable the file provider and dashboard; the router plugin owns the dashboard
 * configuration in the watched host directory.
 */
import { readFile } from "node:fs/promises";

import { makeLandoPaths } from "@lando/paths";
import { ServiceConfig } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import { TRAEFIK_DIAGNOSTICS_ID } from "../diagnostics.ts";
import { type RouterEntrypointLayout, listenerAddress, routerEntrypointLayout } from "../entrypoints.ts";
import { PUBLISHED_HTTPS_PORT_ENV } from "../https-upgrade.ts";
import { AcquisitionState } from "../port-acquisition-state.ts";
import { TRAEFIK_HTTPS_PORT, TRAEFIK_HTTP_PORT } from "../ports.ts";
import { TRAEFIK_DYNAMIC_CONFIG_SOURCE } from "../proxy.ts";
import { acquisitionStateFile } from "../proxy-paths.ts";
import type { ProxyPaths } from "../proxy-types.ts";
import {
  DEFAULT_ROUTER_BIND_ADDRESS,
  normalizeRouterBindAddress,
  resolveEffectiveRouterBindAddress,
  resolvePublishedRouterBindAddress,
} from "../router-bind-address.ts";
import type { AuthorityPorts } from "../routing.ts";
import { TRAEFIK_IMAGE } from "./traefik-image.ts";

export { TRAEFIK_IMAGE };

/** In-container directory Traefik's file provider watches for dynamic routers. */
export const TRAEFIK_DYNAMIC_CONFIG_DIR = "/etc/traefik/dynamic";

export const traefikStaticFlags = (layout: RouterEntrypointLayout): ReadonlyArray<string> => [
  "--log.level=INFO",
  // Lando pins and updates the image; Traefik's own check only calls home and logs advice users cannot act on.
  "--global.checkNewVersion=false",
  "--api.dashboard=true",
  "--api.insecure=true",
  // No forwardedHeaders trust: Traefik replaces client X-Forwarded-* with its own.
  // Generated web servers rely on that X-Forwarded-Proto to report HTTPS to PHP.
  "--entrypoints.web.address=:80",
  "--entrypoints.websecure.address=:443",
  `--entrypoints.traefik.address=:${layout.management}`,
  `--entrypoints.web-published.address=${listenerAddress(layout.published.http)}`,
  `--entrypoints.websecure-published.address=${listenerAddress(layout.published.https)}`,
  // Forward header names as clients send them, so apps still receive their own headers.
  // Traefik strips underscore forms of its X-Forwarded-* headers, and generated nginx and
  // Apache drop other aliasing names, so none of them can stand in for the router's headers.
  "--entrypoints.web.http.aliasHeadersStrategy=keep",
  "--entrypoints.websecure.http.aliasHeadersStrategy=keep",
  "--entrypoints.traefik.http.aliasHeadersStrategy=keep",
  "--entrypoints.web-published.http.aliasHeadersStrategy=keep",
  "--entrypoints.websecure-published.http.aliasHeadersStrategy=keep",
  "--ping=true",
  "--ping.entrypoint=traefik",
  `--providers.file.directory=${TRAEFIK_DYNAMIC_CONFIG_DIR}`,
  "--providers.file.watch=true",
];

/** Start Traefik without overwriting the router-owned dynamic configuration. */
export const traefikStartScript = (layout: RouterEntrypointLayout): string =>
  [`mkdir -p ${TRAEFIK_DYNAMIC_CONFIG_DIR}`, `exec traefik ${traefikStaticFlags(layout).join(" ")}`].join(
    "\n",
  );

export type TraefikPublishPorts = {
  readonly http: number;
  readonly https: number;
  readonly advertised: AuthorityPorts;
  readonly bindAddress?: string;
};

export type TraefikPublishState = {
  readonly mode?: string;
  readonly httpPort?: number;
  readonly httpsPort?: number;
  readonly bindHttpPort?: number;
  readonly bindHttpsPort?: number;
};

const publishPortsOf = (state: TraefikPublishState | undefined): AuthorityPorts => {
  if (state === undefined) return { http: TRAEFIK_HTTP_PORT, https: TRAEFIK_HTTPS_PORT };
  if (state.bindHttpPort !== undefined && state.bindHttpsPort !== undefined) {
    return { http: state.bindHttpPort, https: state.bindHttpsPort };
  }
  if (state.mode === "socket-helper") {
    return { http: TRAEFIK_HTTP_PORT, https: TRAEFIK_HTTPS_PORT };
  }
  if (state.httpPort !== undefined && state.httpsPort !== undefined) {
    return { http: state.httpPort, https: state.httpsPort };
  }
  return { http: TRAEFIK_HTTP_PORT, https: TRAEFIK_HTTPS_PORT };
};

export const resolveTraefikPublishPorts = (state: TraefikPublishState | undefined): TraefikPublishPorts => {
  const publish = publishPortsOf(state);
  return {
    ...publish,
    advertised: {
      http: state?.httpPort ?? publish.http,
      https: state?.httpsPort ?? publish.https,
    },
  };
};

export const buildTraefikServiceConfig = (ports: TraefikPublishPorts): ServiceConfig => {
  const bindAddress = normalizeRouterBindAddress(ports.bindAddress ?? DEFAULT_ROUTER_BIND_ADDRESS);
  const layout = routerEntrypointLayout(ports.advertised);
  return Schema.decodeUnknownSync(ServiceConfig)({
    api: 4,
    type: "compose",
    image: TRAEFIK_IMAGE,
    appMount: false,
    routes: [],
    depends_on: { [TRAEFIK_DIAGNOSTICS_ID]: { condition: "service_healthy", required: true } },
    // Router infrastructure keeps no per-user state, so there is no home to persist.
    home: false,
    command: ["sh", "-c", traefikStartScript(layout)],
    readiness: {
      kind: "command",
      command: ["traefik", "healthcheck", "--ping", `--entrypoints.traefik.address=:${layout.management}`],
      intervalSeconds: 0.25,
      timeoutSeconds: 1,
      retries: 120,
    },
    mounts: [
      {
        type: "bind",
        source: TRAEFIK_DYNAMIC_CONFIG_SOURCE,
        target: TRAEFIK_DYNAMIC_CONFIG_DIR,
        readOnly: false,
      },
    ],
    endpoints: [
      {
        kind: "published",
        name: "web",
        protocol: "http",
        port: 80,
        publication: { bindAddress, hostPort: ports.http },
      },
      {
        kind: "published",
        name: "websecure",
        protocol: "https",
        port: 443,
        publication: { bindAddress, hostPort: ports.https },
      },
    ],
    ports: [String(layout.management)],
    cap_add: ["NET_BIND_SERVICE"],
    environment: {
      [PUBLISHED_HTTPS_PORT_ENV]: String(ports.advertised.https),
    },
  });
};

const loadAcquisitionState: Effect.Effect<AcquisitionState | undefined> = Effect.gen(function* () {
  const resolved = makeLandoPaths();
  const paths: ProxyPaths = { platform: resolved.platform, globalAppRoot: resolved.globalAppRoot };
  const text = yield* Effect.tryPromise(() => readFile(acquisitionStateFile(paths), "utf8")).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (text === undefined) return undefined;
  return yield* Effect.try({
    try: () => Schema.decodeUnknownSync(AcquisitionState)(JSON.parse(text)),
    catch: (error) => error,
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));
});

const toPublishState = (state: AcquisitionState): TraefikPublishState => ({
  mode: state.mode,
  httpPort: state.httpPort,
  httpsPort: state.httpsPort,
  ...(state.bindHttpPort === undefined ? {} : { bindHttpPort: state.bindHttpPort }),
  ...(state.bindHttpsPort === undefined ? {} : { bindHttpsPort: state.bindHttpsPort }),
});

export const resolveTraefikPublication = (
  state: AcquisitionState | undefined,
  fallback: string,
): TraefikPublishPorts => ({
  ...resolveTraefikPublishPorts(state === undefined ? undefined : toPublishState(state)),
  bindAddress:
    state?.mode === "socket-helper"
      ? DEFAULT_ROUTER_BIND_ADDRESS
      : resolvePublishedRouterBindAddress(state?.fingerprint.bindAddress, fallback),
});

const traefikGlobalService: Effect.Effect<ServiceConfig> = Effect.gen(function* () {
  const state = yield* loadAcquisitionState;
  const fallback = yield* resolveEffectiveRouterBindAddress();
  return buildTraefikServiceConfig(resolveTraefikPublication(state, fallback));
});

export default traefikGlobalService;
