/**
 * `@lando/proxy-traefik` — Traefik-backed RouterService + bundled global service.
 *
 * The `globalServices` map is the compiled-binary-safe contribution surface:
 * `global configuration reconciliation`'s bundled-first loader reads it instead of dynamically
 * importing the manifest `module:` path (which cannot resolve in a
 * `bun build --compile` binary).
 */

import {
  type GlobalServiceContributionEffect,
  type LandoPluginContext,
  definePlugin,
} from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import { Layer, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import packageJson from "../package.json";

import { advertisedProxyPortsCheck } from "./advertised-proxy-ports.ts";
import { routerBindAddressCheck } from "./doctor-bind-address.ts";
import { legacyRouteFilesCheck } from "./doctor-legacy-routes.ts";
import { makeLoopbackForwarderDoctor } from "./doctor-loopback-forwarder.ts";
import { socketProxyHelperDoctorCheck } from "./doctor-socket-proxy-helper.ts";
import { proxyTlsDoctorCheck } from "./doctor-tls.ts";
import { routerFileWatcherCheck } from "./doctor-watcher.ts";
import diagnosticsGlobalService from "./global-services/diagnostics.ts";
import traefikGlobalService from "./global-services/traefik.ts";
import { leftoverProxyPortsCheck } from "./leftover-proxy-ports.ts";
import { makeLoopbackForwarderHostMaintainer } from "./loopback-forwarder-host-maintainer.ts";
import { preferredHostPortsCheck } from "./preferred-host-ports.ts";
import { layer } from "./proxy.ts";
import { makeSocketProxyHostMaintainer } from "./socket-proxy-host-maintainer.ts";

export const PLUGIN_NAME = "@lando/proxy-traefik" as const;

export { advertisedProxyPortsCheck } from "./advertised-proxy-ports.ts";
export {
  TRAEFIK_DIAGNOSTICS_CONTAINER_DIR,
  TRAEFIK_DIAGNOSTICS_HOSTNAME,
  TRAEFIK_DIAGNOSTICS_ID,
  TRAEFIK_DIAGNOSTICS_PORT,
  renderTraefikDiagnosticHtml,
  renderTraefikDiagnosticNginxConfig,
  renderTraefikFallbackConfig,
} from "./diagnostics.ts";
export { routerBindAddressCheck } from "./doctor-bind-address.ts";
export { legacyRouteFilesCheck } from "./doctor-legacy-routes.ts";
export { socketProxyHelperDoctorCheck } from "./doctor-socket-proxy-helper.ts";
export { proxyTlsDoctorCheck } from "./doctor-tls.ts";
export { routerFileWatcherCheck } from "./doctor-watcher.ts";
export {
  TRAEFIK_DIAGNOSTICS_COMMAND,
  TRAEFIK_DIAGNOSTICS_HEALTHCHECK,
  TRAEFIK_DIAGNOSTICS_IMAGE,
} from "./global-services/diagnostics.ts";
export { TRAEFIK_DYNAMIC_CONFIG_DIR, TRAEFIK_IMAGE } from "./global-services/traefik.ts";
export { leftoverProxyPortsCheck } from "./leftover-proxy-ports.ts";
export { preferredHostPortsCheck } from "./preferred-host-ports.ts";
export { layer, makeTraefikRouterService, renderTraefikDynamicConfig } from "./proxy.ts";
export { appCertificateFiles } from "./proxy-paths.ts";
export const routerServices = new Map([
  [
    "traefik",
    {
      make: (ctx: LandoPluginContext) =>
        layer(ctx.stateStore).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, ctx.httpClient))),
    },
  ],
]);

export const globalServices: ReadonlyMap<string, GlobalServiceContributionEffect> = new Map([
  ["traefik", traefikGlobalService],
  ["traefik-diagnostics", diagnosticsGlobalService],
]);

export const manifest = Schema.decodeSync(PluginManifest)({
  name: PLUGIN_NAME,
  version: packageJson.version,
  api: 4,
  requires: { "@lando/core": "^4.0.0" },
  description: "Traefik-backed `RouterService` contributing routerServices: [traefik].",
  enabled: true,
  contributes: {
    routerServices: [
      {
        id: "traefik",
        module: "./src/proxy.ts",
        requires: { globalServices: ["traefik"] },
        defaultFor: { platform: ["darwin", "linux", "win32"] },
      },
    ],
    globalServices: [
      {
        id: "traefik",
        module: "./src/global-services/traefik.ts",
        enabledByDefault: true,
        requires: { providerCapabilities: ["sharedCrossAppNetwork"] },
        summary: "Global Traefik router",
      },
      {
        id: "traefik-diagnostics",
        module: "./src/global-services/diagnostics.ts",
        enabledByDefault: true,
        requires: { providerCapabilities: ["sharedCrossAppNetwork"] },
        summary: "Unmatched route diagnostics",
      },
    ],
  },
  entry: "./src/index.ts",
});

export const plugin = definePlugin({
  name: manifest.name,
  manifest,
  routerServices,
  globalServices,
  doctorChecks: [
    proxyTlsDoctorCheck,
    leftoverProxyPortsCheck,
    preferredHostPortsCheck,
    advertisedProxyPortsCheck,
    routerFileWatcherCheck,
    legacyRouteFilesCheck,
    routerBindAddressCheck,
    socketProxyHelperDoctorCheck,
    makeLoopbackForwarderDoctor(),
  ],
  hostMaintainers: [
    ...(process.platform === "linux" ? [makeSocketProxyHostMaintainer()] : []),
    ...(process.platform === "darwin" ? [makeLoopbackForwarderHostMaintainer()] : []),
  ],
});
