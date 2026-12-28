import { DesktopServiceConfig } from "@lando/sdk/schema/services/desktop";
import type {
  ServiceBuildAcquisition,
  ServiceFeatureContext,
  ServiceFeatureDefinition,
  ServiceType,
} from "@lando/sdk/services";
import { Schema } from "effect";

import { UNSUPPORTED_LAUNCHER_EXTRA_ARGS_REMEDIATION } from "./_extra-args.ts";
import {
  rootIdentity,
  serviceFeatureApply,
  serviceFeatureDeclareEndpoints,
  serviceFeatureValidateEffective,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import { landoImageFilesBuildStep } from "./_image-files.ts";
import {
  type ListenerContract,
  assertListenerConfig,
  launcherAuthority,
  primaryPortSelector,
  servicePortEndpoints,
} from "./_port-helpers.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";
import { tcpProbe, tcpThenProbe } from "./_tcp-probe.ts";

export const DESKTOP_IMAGE = "debian:13-slim";
export const DESKTOP_FEATURE_ID = "service-lando.desktop";
export const DESKTOP_LAUNCHER_PATH = "/usr/local/bin/lando-desktop";
export const DESKTOP_NOVNC_ROOT = "/usr/share/novnc";
export const DESKTOP_DEFAULTS_PATH = `${DESKTOP_NOVNC_ROOT}/defaults.json`;
const DESKTOP_NOVNC_VERSION = "1.6.0";
const DESKTOP_NOVNC_SHA256 = "5066103959ef4e9b10f37e5a148627360dd8414e4cf8a7db92bdbd022e728aaa";
const DESKTOP_NOVNC_TARBALL_PATH = `/tmp/lando-novnc-${DESKTOP_NOVNC_VERSION}.tar.gz`;
const DESKTOP_NOVNC_URL = `https://github.com/novnc/noVNC/archive/refs/tags/v${DESKTOP_NOVNC_VERSION}.tar.gz`;
const DESKTOP_FLUXBOX_HOME = "/etc/lando-desktop/fluxbox-home";
const DESKTOP_FLUXBOX_OVERLAY_PATH = `${DESKTOP_FLUXBOX_HOME}/.fluxbox/overlay`;
const DESKTOP_LIGHTTPD_CONFIG_PATH = "/etc/lando-desktop/lighttpd.conf";

export const DESKTOP_LISTENER = {
  port: 6080,
  daemon: "noVNC",
  when: "All desktop services; the X display TCP listener and loopback VNC listener are fixed",
  reserved: [
    { port: 6000, use: "X display TCP listener" },
    { port: 5900, use: "loopback VNC listener" },
  ],
  launcher: { setting: (port: number) => `--port ${port}` },
} as const satisfies ListenerContract;

const PACKAGES_STEP_ID = `${DESKTOP_FEATURE_ID}:packages`;
const VIEWER_STEP_ID = `${DESKTOP_FEATURE_ID}:viewer`;
const FILES_STEP_ID = `${DESKTOP_FEATURE_ID}:files`;

const DESKTOP_PACKAGES_SCRIPT = [
  "set -eux",
  "export DEBIAN_FRONTEND=noninteractive",
  "apt-get update",
  "apt-get install -y --no-install-recommends xvfb x11vnc lighttpd fluxbox x11-utils",
  "rm -rf /var/lib/apt/lists/*",
].join("; ");

const DESKTOP_VIEWER_SCRIPT = [
  "set -eu",
  "rm -rf /tmp/lando-novnc /usr/share/novnc",
  "mkdir -p /tmp/lando-novnc /usr/share/novnc",
  `tar -xzf ${DESKTOP_NOVNC_TARBALL_PATH} -C /tmp/lando-novnc`,
  `root=/tmp/lando-novnc/noVNC-${DESKTOP_NOVNC_VERSION}`,
  'cp -R "$root/app" "$root/core" "$root/vendor" /usr/share/novnc/',
  'cp "$root/package.json" "$root/vnc.html" "$root/mandatory.json" "$root/LICENSE.txt" /usr/share/novnc/',
  `rm -rf /tmp/lando-novnc ${DESKTOP_NOVNC_TARBALL_PATH}`,
].join("; ");

const DESKTOP_NOVNC_ACQUISITION: Extract<ServiceBuildAcquisition, { readonly kind: "file" }> = {
  kind: "file",
  url: DESKTOP_NOVNC_URL,
  sha256: DESKTOP_NOVNC_SHA256,
  contextName: `desktop-novnc-${DESKTOP_NOVNC_VERSION}`,
  path: DESKTOP_NOVNC_TARBALL_PATH,
  executable: false,
};

const DESKTOP_LAUNCHER = `#!/usr/bin/env bash
set -u

port=6080
if [ "\${1:-}" = "--port" ] && [ -n "\${2:-}" ]; then
  port="$2"
fi

export DISPLAY=:0

pids=()

shutdown() {
  trap - TERM INT
  if [ "\${#pids[@]}" -gt 0 ]; then
    kill -TERM "\${pids[@]}" 2>/dev/null || true
    wait 2>/dev/null || true
  fi
  exit 0
}
trap shutdown TERM INT

fail() {
  printf 'lando-desktop: %s\\n' "$*" >&2
  exit 1
}

Xvfb :0 -screen 0 1920x1080x24 -listen tcp -ac &
xvfb=$!
pids+=("$xvfb")

display_ready=0
for _ in $(seq 1 100); do
  if xdpyinfo -display :0 >/dev/null 2>&1; then
    display_ready=1
    break
  fi
  if ! kill -0 "$xvfb" 2>/dev/null; then
    break
  fi
  sleep 0.1
done
if [ "$display_ready" -ne 1 ]; then
  fail "Xvfb did not become ready on display :0"
fi

HOME=${DESKTOP_FLUXBOX_HOME} fluxbox &
pids+=("$!")

x11vnc -display :0 -forever -shared -nopw -localhost -rfbport 5900 -quiet &
vnc=$!
pids+=("$vnc")

vnc_ready=0
for _ in $(seq 1 100); do
  if (exec 3<>/dev/tcp/127.0.0.1/5900) 2>/dev/null; then
    vnc_ready=1
    break
  fi
  if ! kill -0 "$vnc" 2>/dev/null; then
    break
  fi
  sleep 0.1
done
if [ "$vnc_ready" -ne 1 ]; then
  fail "x11vnc did not become ready on 127.0.0.1:5900"
fi

printf 'lando-desktop: starting noVNC on port %s\\n' "$port" >&2
lighttpd -D -f ${DESKTOP_LIGHTTPD_CONFIG_PATH} &
pids+=("$!")

status=0
wait -n "\${pids[@]}" || status=$?
printf 'lando-desktop: a child process exited (status %s)\\n' "$status" >&2
kill -TERM "\${pids[@]}" 2>/dev/null || true
wait 2>/dev/null || true
exit 1
`;

const DESKTOP_DEFAULTS_JSON = `${JSON.stringify(
  {
    autoconnect: true,
    resize: "scale",
    reconnect: true,
    reconnect_delay: 1000,
  },
  null,
  2,
)}\n`;

const desktopLighttpdConfig = (port: number): string =>
  `server.document-root = "${DESKTOP_NOVNC_ROOT}"
server.port = ${port}
server.bind = "0.0.0.0"
server.errorlog = "/dev/stderr"
index-file.names = ( "vnc.html" )
server.modules = ( "mod_indexfile", "mod_wstunnel" )
mimetype.assign = (
  ".html" => "text/html",
  ".js" => "text/javascript",
  ".css" => "text/css",
  ".json" => "application/json",
  ".svg" => "image/svg+xml",
  ".png" => "image/png",
  ".ico" => "image/x-icon",
  ".mp3" => "audio/mpeg",
  ".oga" => "audio/ogg",
  ".woff" => "font/woff",
  ".ttf" => "font/ttf"
)
$HTTP["url"] =~ "^/websockify" {
  wstunnel.server = ( "" => ( ( "host" => "127.0.0.1", "port" => "5900" ) ) )
  wstunnel.frame-type = "binary"
}
`;

export const desktopProbes = (port: number) => ({
  healthcheck: tcpProbe(port, 20),
  readiness: tcpThenProbe(port, ["xdpyinfo", "-display", ":0"], 20),
});

const selectPort = primaryPortSelector(DESKTOP_LISTENER);

const applyDesktopFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  assertListenerConfig(service, DESKTOP_LISTENER);
  const port = selectPort(service);

  ctx.setArtifact({ kind: "ref", ref: service.image ?? DESKTOP_IMAGE });
  if (service.command === undefined) {
    ctx.setCommand(["/bin/bash", DESKTOP_LAUNCHER_PATH, "--port", String(port)]);
  }
  if (service.command !== undefined || service.entrypoint !== undefined) {
    ctx.setListenerAuthority(launcherAuthority(DESKTOP_LISTENER, port));
  }
  const probes = desktopProbes(port);
  ctx.setHealthcheck(probes.healthcheck);
  ctx.setReadiness(probes.readiness);

  ctx.addBuildStep({
    id: PACKAGES_STEP_ID,
    phase: "build",
    user: "root",
    command: ["sh", "-c", DESKTOP_PACKAGES_SCRIPT],
  });
  ctx.addBuildStep({
    id: VIEWER_STEP_ID,
    phase: "build",
    user: "root",
    acquisitions: [DESKTOP_NOVNC_ACQUISITION],
    buildKeyInputs: {
      novnc: { version: DESKTOP_NOVNC_VERSION, sha256: DESKTOP_NOVNC_SHA256 },
    },
    command: ["sh", "-c", DESKTOP_VIEWER_SCRIPT],
  });
  ctx.addBuildStep(
    landoImageFilesBuildStep(FILES_STEP_ID, [
      { path: DESKTOP_LAUNCHER_PATH, content: DESKTOP_LAUNCHER },
      { path: DESKTOP_DEFAULTS_PATH, content: DESKTOP_DEFAULTS_JSON },
      { path: DESKTOP_FLUXBOX_OVERLAY_PATH, content: "background: unset\n" },
      { path: DESKTOP_LIGHTTPD_CONFIG_PATH, content: desktopLighttpdConfig(port) },
    ]),
  );

  applyAuthoredProcessFields(ctx);
};

export const desktopServiceFeature: ServiceFeatureDefinition = {
  id: DESKTOP_FEATURE_ID,
  schema: Schema.Unknown,
  priority: 600,
  validateEffective: serviceFeatureValidateEffective(DESKTOP_FEATURE_ID, (ctx) => {
    assertListenerConfig(ctx.normalizedConfig, DESKTOP_LISTENER);
    return { handledServiceFields: [] };
  }),
  declareEndpoints: serviceFeatureDeclareEndpoints(DESKTOP_FEATURE_ID, (ctx) =>
    servicePortEndpoints(ctx, {
      port: selectPort(ctx.normalizedConfig),
      protocol: "http",
    }).map((endpoint) => ({ ...endpoint, name: "ui", scan: { path: "/" } })),
  ),
  apply: serviceFeatureApply(
    DESKTOP_FEATURE_ID,
    "desktop service feature failed to apply",
    applyDesktopFeature,
  ),
};

export const desktopServiceType: ServiceType = {
  id: "desktop",
  name: "desktop",
  base: "lando",
  plannedPort: selectPort,
  extraArgsRemediation: UNSUPPORTED_LAUNCHER_EXTRA_ARGS_REMEDIATION(
    "Desktop",
    "Put flags in command: or remove extraArgs.",
  ),
  artifacts: { default: DESKTOP_IMAGE },
  identity: rootIdentity(),
  schema: DesktopServiceConfig,
  resolve: (input) =>
    serviceTypeResolve("desktop", "desktop service type failed to resolve", () => {
      assertListenerConfig(input.service, DESKTOP_LISTENER);
      return {
        base: "lando",
        normalizedConfig: {
          ...input.service,
          type: "desktop",
          image: input.service.image ?? DESKTOP_IMAGE,
          ...(input.service.appMount === undefined ? { appMount: false } : {}),
        },
        features: [{ id: DESKTOP_FEATURE_ID }, { id: "lando.app-mount", config: { target: "/app" } }],
      };
    }),
};
