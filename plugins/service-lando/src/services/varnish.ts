import { ServiceTypeError } from "@lando/sdk/errors";
import { PortNumber, ServiceName, parseShortVolume } from "@lando/sdk/schema";
import { VarnishServiceConfig } from "@lando/sdk/schema/services/varnish";
import type { ServiceFeatureContext, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { UNSUPPORTED_LAUNCHER_EXTRA_ARGS_REMEDIATION } from "./_extra-args.ts";
import { rootIdentity, serviceFeatureApply, serviceFeatureValidateEffective } from "./_feature-helpers.ts";
import {
  type ListenerContract,
  assertListenerConfig,
  launcherAuthority,
  primaryPortSelector,
  servicePortEndpoints,
} from "./_port-helpers.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";
import { tcpProbe } from "./_tcp-probe.ts";
import { VARNISH_IMAGES } from "./default-images.ts";

export const DEFAULT_PORT = Schema.decodeUnknownSync(PortNumber)(80);
export const VARNISH_LISTENER = {
  port: DEFAULT_PORT,
  daemon: "Varnish",
  when: "All Varnish services; management reservation applies to the bundled launcher",
  reserved: [{ port: 6082, use: "management interface" }],
  launcher: { setting: (port: number) => `-a :${port}` },
} as const satisfies ListenerContract;
const DEFAULT_BACKEND_PORT = "80";
const VCL_TARGET = "/etc/varnish/default.vcl";
const GENERATED_VCL_PATH = "/tmp/lando-backend.vcl";
const VERSIONS = Object.keys(VARNISH_IMAGES);

export const VARNISH_FEATURE_ID = "service-lando.varnish";
export const VARNISH_VCL_TARGET = VCL_TARGET;

/** Whether a mount puts a file at the VCL path. `mounts`, `storage` and `tmpfs` replace `volumes` and `configs` there. */
const suppliesVcl = (service: ServiceFeatureContext["normalizedConfig"]): boolean => {
  const mount = service.mounts
    ?.map((entry) => (typeof entry === "string" ? parseShortVolume(entry) : entry))
    .find(({ target }) => target === VCL_TARGET);
  if (mount !== undefined) return mount.type === "inline" || mount.source !== undefined;
  const replaced =
    service.storage?.some((entry) => (typeof entry === "string" ? entry : entry.target) === VCL_TARGET) ||
    service.tmpfs?.some((entry) => entry.split(":", 1)[0] === VCL_TARGET);
  if (replaced) return false;
  return (
    (service.configs ?? []).some(({ target }) => target === VCL_TARGET) ||
    (service.volumes ?? []).some(({ source, target }) => target === VCL_TARGET && source !== undefined)
  );
};

const varnishdCommand = (vclFile: string, listenPort: number): string =>
  `exec varnishd -F -f ${vclFile} -a :${String(listenPort)} -T localhost:6082 -s malloc,\${VARNISH_SIZE:-64m} -j none`;

const generatedVclCommand = (listenPort: number): string =>
  `printf 'vcl 4.0;\\nbackend default { .host = "%s"; .port = "%s"; }\\n' "$VARNISH_BACKEND_HOST" "$VARNISH_BACKEND_PORT" > ${GENERATED_VCL_PATH} && ${varnishdCommand(GENERATED_VCL_PATH, listenPort)}`;

const ownsLandoLauncher = (service: ServiceFeatureContext["normalizedConfig"]): boolean =>
  service.command === undefined && service.entrypoint === undefined;

const varnishListener = (service: ServiceFeatureContext["normalizedConfig"]): ListenerContract =>
  ownsLandoLauncher(service)
    ? VARNISH_LISTENER
    : { port: VARNISH_LISTENER.port, daemon: VARNISH_LISTENER.daemon };

const applyVarnishFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  assertListenerConfig(service, varnishListener(service));
  const port = selectPort(service);
  const backend = service.backend ?? "";

  ctx.setArtifact({ kind: "ref", ref: service.image ?? VARNISH_IMAGES["7"] });
  ctx.addEnv("VARNISH_BACKEND_HOST", backend);
  ctx.addEnv("VARNISH_BACKEND_PORT", service.environment?.VARNISH_BACKEND_PORT ?? DEFAULT_BACKEND_PORT);
  // Primary HTTP loopback works for both Lando and authored launchers; varnishadm needs the management interface.
  ctx.setHealthcheck(tcpProbe(port, 5));
  if (backend.length > 0) {
    ctx.addDependency({
      service: ServiceName.make(backend),
      condition: "service_healthy",
      required: true,
    });
  }

  applyAuthoredProcessFields(ctx, ["command", "entrypoint", "workingDirectory"]);
  // Official varnish images run as a non-root USER; varnishd also jails away from root.
  // Root plus `-j none` is required to bind :80 under rootless Podman.
  ctx.setUser(service.user ?? "root");

  if (ownsLandoLauncher(service)) {
    ctx.setEntrypoint(["/bin/sh", "-c"]);
    if (suppliesVcl(service)) {
      ctx.setCommand([varnishdCommand(VCL_TARGET, port)]);
    } else {
      ctx.addEnv("VARNISH_VCL_FILE", GENERATED_VCL_PATH);
      ctx.setCommand([generatedVclCommand(port)]);
    }
  } else {
    ctx.setListenerAuthority(launcherAuthority(VARNISH_LISTENER, port));
  }
};

export const varnishServiceFeature: ServiceFeatureDefinition = {
  id: VARNISH_FEATURE_ID,
  schema: Schema.Unknown,
  priority: 600,
  validateEffective: serviceFeatureValidateEffective(VARNISH_FEATURE_ID, (ctx) => {
    assertListenerConfig(ctx.normalizedConfig, varnishListener(ctx.normalizedConfig));
    return { handledServiceFields: [] };
  }),
  declareEndpoints: (ctx) =>
    Effect.sync(() =>
      servicePortEndpoints(ctx, {
        port: selectPort(ctx.normalizedConfig),
        protocol: "http",
      }),
    ),
  apply: serviceFeatureApply(
    VARNISH_FEATURE_ID,
    "varnish service feature failed to apply",
    applyVarnishFeature,
  ),
};

const selectPort = primaryPortSelector(VARNISH_LISTENER);
const makeVarnishServiceType = (id: string, image: string): ServiceType => ({
  id,
  name: "varnish",
  base: "lando",
  plannedPort: selectPort,
  extraArgsRemediation: UNSUPPORTED_LAUNCHER_EXTRA_ARGS_REMEDIATION(
    "Varnish",
    "Put flags in command: or configure VCL through config.vcl / backend:.",
  ),
  versions: VERSIONS,
  artifacts: VARNISH_IMAGES,
  identity:
    image === VARNISH_IMAGES["6"]
      ? rootIdentity()
      : {
          defaultUser: "varnish",
          homes: { root: "/root" },
        },
  schema: VarnishServiceConfig,
  resolve: (input) => {
    const backend = input.service.backend?.trim() ?? "";
    if (backend.length === 0) {
      return Effect.fail(
        new ServiceTypeError({
          message: "A backend naming an app service to cache is required.",
          issues: [
            {
              path: ["backend"],
              message: "A backend naming an app service to cache is required.",
              suggestion: "Add backend: pointing at an existing service in this Landofile.",
            },
          ],
          serviceType: id,
          remediation: "Add backend: pointing at an existing service in this Landofile.",
        }),
      );
    }

    return Effect.succeed({
      base: "lando",
      normalizedConfig: {
        ...input.service,
        type: "varnish",
        image: input.service.image ?? image,
        backend,
        certs: input.service.certs ?? true,
      },
      features: [{ id: VARNISH_FEATURE_ID }],
    });
  },
});

export const varnish6ServiceType = makeVarnishServiceType("varnish:6", VARNISH_IMAGES["6"]);
export const varnish7ServiceType = makeVarnishServiceType("varnish:7", VARNISH_IMAGES["7"]);
export const varnishServiceType = makeVarnishServiceType("varnish", VARNISH_IMAGES["7"]);
