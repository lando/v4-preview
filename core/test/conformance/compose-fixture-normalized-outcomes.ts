import { expect } from "bun:test";
import { resolve } from "node:path";

import type { ServiceConfig, ServicePlan } from "@lando/core/schema";
import { ServiceName } from "@lando/core/schema";
import type { ComposeDispositionMatch } from "@lando/landofile/compose/rejections";
import { composeServiceDispositions } from "@lando/sdk/landofile";
import { landoAppStoreName, landoServiceStorageName } from "@lando/sdk/schema";
import { GIT_APP_MOUNT_TRUST } from "../_support/git-mount-trust.ts";
import {
  COMPOSE_FIXTURE_ASSERTIONS,
  type ComposePlanAssertion,
} from "./compose-fixture-assertion-metadata.ts";
import {
  ComposeFixtureOutcomeError,
  type OutcomeContext,
  fixtureEnvEntry,
  valueAt,
} from "./compose-fixture-outcome-values.ts";
import {
  matchedVolumes,
  normalizedSourceValue,
  requireDecodedSource,
  requireProducedValue,
} from "./compose-fixture-source-values.ts";

type ServiceOutcomeContext = {
  readonly appSlug: string;
  readonly appRoot: string;
  readonly match: ComposeDispositionMatch;
  readonly planService: ServicePlan;
  readonly service: ServiceConfig;
};

const expectedHealthcheck = (
  healthcheck: NonNullable<ServiceConfig["healthcheck"]>,
): ServicePlan["healthcheck"] =>
  healthcheck === false
    ? { kind: "none", intervalSeconds: 10, timeoutSeconds: 5, retries: 5 }
    : {
        kind: healthcheck.kind ?? "command",
        intervalSeconds: healthcheck.intervalSeconds ?? 10,
        timeoutSeconds: healthcheck.timeoutSeconds ?? 5,
        retries: healthcheck.retries ?? 5,
        ...(healthcheck.command === undefined ? {} : { command: healthcheck.command }),
        ...(healthcheck.url === undefined ? {} : { url: healthcheck.url }),
        ...(healthcheck.port === undefined ? {} : { port: healthcheck.port }),
        ...(healthcheck.startPeriodSeconds === undefined
          ? {}
          : { startPeriodSeconds: healthcheck.startPeriodSeconds }),
      };

const expectedEnvironment = (serviceName: string, service: ServiceConfig) => ({
  // Host reachability is realized for every service from the provider's declared
  // capability, so the plan carries the host alias variable alongside the
  // authored environment.
  LANDO_HOST_IP: "host.lando.internal",
  ...GIT_APP_MOUNT_TRUST,
  ...Object.fromEntries((service.env_file ?? []).map((_, index) => fixtureEnvEntry(serviceName, index))),
  ...(service.environment ?? {}),
});

const expectedEndpoints = (
  assertion: "internal-endpoints" | "published-endpoints",
  service: ServiceConfig,
): ServicePlan["endpoints"] =>
  assertion === "published-endpoints"
    ? (service.ports ?? []).map((port) => ({
        kind: "published" as const,
        port: port.target,
        protocol: port.protocol === "udp" ? "udp" : "tcp",
        publication: {
          ...(port.hostIp === undefined ? {} : { bindAddress: port.hostIp }),
          ...(port.published === undefined ? {} : { hostPort: port.published }),
        },
        ...(port.name === undefined ? {} : { name: port.name }),
        ...(port.appProtocol === undefined ? {} : { appProtocol: port.appProtocol }),
      }))
    : (service.expose ?? []).map((port) => ({ kind: "internal" as const, port, protocol: "tcp" as const }));

const assertArtifact = (
  assertion: "artifact-build" | "artifact-ref",
  context: ServiceOutcomeContext,
): void => {
  const { appRoot, planService, service } = context;
  requireProducedValue(planService.artifact, context.match, "ServicePlan.artifact");
  if (assertion === "artifact-ref") {
    if (service.image === undefined) throw new ComposeFixtureOutcomeError("Compose image missing");
    expect<unknown>(planService.artifact).toEqual({ kind: "ref", ref: service.image });
    return;
  }
  const build = service.build;
  if (build === undefined || !("context" in build) || typeof build.context !== "string") {
    throw new ComposeFixtureOutcomeError("Compose build missing");
  }
  expect<unknown>(planService.artifact).toEqual({
    kind: "build",
    context: resolve(appRoot, build.context),
    ...(build.args === undefined ? {} : { args: build.args }),
    ...(build.target === undefined ? {} : { target: build.target }),
    ...(build.dockerfileInline === undefined
      ? build.dockerfile === undefined
        ? {}
        : { spec: build.dockerfile }
      : { specInline: build.dockerfileInline }),
  });
};

const assertVolumes = (context: ServiceOutcomeContext): void => {
  const { appSlug, appRoot, planService, service } = context;
  for (const volume of matchedVolumes(context.match, service)) {
    switch (volume.type) {
      case "bind": {
        const projected = planService.mounts.find((mount) => String(mount.target) === volume.target);
        requireProducedValue(projected, context.match, "ServicePlan.mounts");
        expect(projected).toMatchObject({
          type: "bind",
          source: resolve(appRoot, volume.source ?? ""),
          target: volume.target,
          readOnly: volume.readOnly,
          ...(volume.createHostPath === false ? { createHostPath: false } : {}),
        });
        break;
      }
      case "volume": {
        const projected = planService.mounts.find((mount) => String(mount.target) === volume.target);
        requireProducedValue(projected, context.match, "ServicePlan.mounts");
        expect<unknown>(projected).toEqual({
          type: "volume",
          origin: "authored",
          store:
            volume.source === undefined
              ? landoServiceStorageName(appSlug, String(planService.name), volume.target)
              : landoAppStoreName(appSlug, volume.source),
          target: volume.target,
          readOnly: volume.readOnly,
          ...(volume.subpath === undefined ? {} : { subpath: volume.subpath }),
        });
        break;
      }
      case "tmpfs": {
        const projected = planService.mounts.find((mount) => String(mount.target) === volume.target);
        requireProducedValue(projected, context.match, "ServicePlan.mounts");
        const options = [
          ...(volume.tmpfs?.size === undefined ? [] : [`size=${volume.tmpfs.size}`]),
          ...(volume.tmpfs?.mode === undefined ? [] : [`mode=${volume.tmpfs.mode.toString(8)}`]),
        ].join(",");
        expect<unknown>(projected).toEqual({
          type: "tmpfs",
          origin: "authored",
          target: volume.target,
          readOnly: volume.readOnly,
          ...(options.length === 0 ? {} : { options }),
        });
        break;
      }
    }
  }
};

export const assertNormalizedMatch = (match: ComposeDispositionMatch, context: OutcomeContext): true => {
  if (match.service === undefined) throw new ComposeFixtureOutcomeError("Service match missing service name");
  const root = match.matrixPath.split(".")[0] ?? match.matrixPath;
  const entry = composeServiceDispositions[root];
  expect(entry?.planTarget).toBeDefined();
  if (entry?.planTarget === undefined)
    throw new ComposeFixtureOutcomeError(`Missing plan target for ${root}`);
  const service = context.landofile.services?.[ServiceName.make(match.service)];
  if (service === undefined) throw new ComposeFixtureOutcomeError(`Missing decoded service ${match.service}`);
  const metadata = COMPOSE_FIXTURE_ASSERTIONS[root];
  if (metadata === undefined) {
    throw new ComposeFixtureOutcomeError(`Missing plan assertion for ${root}`);
  }
  const planAssertion: ComposePlanAssertion = metadata.assertion;
  requireDecodedSource(
    normalizedSourceValue({
      match,
      service,
      assertion: planAssertion,
      configTarget: metadata.configTarget ?? root,
    }),
    match,
  );
  const planService = context.plan.services[ServiceName.make(match.service)];
  if (planService === undefined)
    throw new ComposeFixtureOutcomeError(`Missing planned service ${match.service}`);
  const serviceContext: ServiceOutcomeContext = {
    appSlug: context.plan.slug,
    appRoot: context.appRoot,
    match,
    planService,
    service,
  };
  switch (planAssertion) {
    case "configs":
      for (const grant of service.configs ?? []) {
        const definition = grant.source === undefined ? undefined : context.landofile.configs?.[grant.source];
        if (definition?.file === undefined)
          throw new ComposeFixtureOutcomeError("Missing file-backed config");
        const target = grant.target ?? `/${grant.source}`;
        const mount = planService.mounts.find((mount) => mount.target === target);
        requireProducedValue(mount, match, "ServicePlan.mounts");
        expect<unknown>(mount).toEqual({
          type: "bind",
          source: resolve(context.appRoot, definition.file),
          target,
          readOnly: true,
          realization: "passthrough",
          createHostPath: false,
          origin: "authored",
          relativeTo: "app",
          ...(grant.mode === undefined
            ? {}
            : { fileMode: typeof grant.mode === "string" ? Number.parseInt(grant.mode, 8) : grant.mode }),
        });
      }
      return true;
    case "secrets": {
      const files = (service.secrets ?? []).map(({ source, target }) => {
        const name = typeof source === "string" ? source : "";
        const file = context.landofile.secrets?.[name]?.file;
        if (file === undefined) throw new ComposeFixtureOutcomeError("Missing file-backed secret");
        return expect.objectContaining({
          name,
          target: resolve("/run/secrets", target ?? name),
          source: { kind: "file", path: resolve(context.appRoot, file), relativeTo: "app" },
        });
      });
      expect(planService.secretFiles).toEqual(files);
      return true;
    }
    case "networks":
      for (const [key, attachment] of Object.entries(service.networks ?? {})) {
        if (key === "default") {
          expect(context.plan.networking?.perAppBridge).toBeDefined();
          if (attachment.aliases !== undefined)
            expect(context.plan.networking?.perAppBridge?.aliases?.[planService.name]).toEqual(
              attachment.aliases,
            );
        } else {
          const network = context.plan.networking?.authoredNetworks?.find((entry) => entry.key === key);
          expect(network?.members[planService.name]?.aliases).toEqual([
            `${planService.name}.${context.plan.slug}.internal`,
            ...(attachment.aliases ?? []),
          ]);
        }
      }
      return true;
    case "artifact-build":
    case "artifact-ref":
      assertArtifact(planAssertion, serviceContext);
      return true;
    case "dependencies":
      requireProducedValue(planService.dependsOn, match, "ServicePlan.dependsOn");
      expect<unknown>(planService.dependsOn).toEqual(
        (service.depends_on ?? []).map((dependency) => ({
          service: dependency.service,
          condition: dependency.condition ?? "service_started",
          required: dependency.required ?? true,
        })),
      );
      return true;
    case "environment":
      requireProducedValue(planService.environment, match, "ServicePlan.environment");
      expect(planService.environment).toEqual(expectedEnvironment(match.service, service));
      return true;
    case "internal-endpoints":
    case "published-endpoints":
      requireProducedValue(planService.endpoints, match, "ServicePlan.endpoints");
      expect(planService.endpoints).toEqual(expectedEndpoints(planAssertion, service));
      return true;
    case "healthcheck":
      if (service.healthcheck === undefined) throw new ComposeFixtureOutcomeError("Healthcheck missing");
      requireProducedValue(planService.healthcheck, match, "ServicePlan.healthcheck");
      expect(planService.healthcheck).toEqual(expectedHealthcheck(service.healthcheck));
      return true;
    case "volumes":
      assertVolumes(serviceContext);
      return true;
    case "tmpfs":
      for (const entry of service.tmpfs ?? []) {
        const separator = entry.indexOf(":");
        const target = separator === -1 ? entry : entry.slice(0, separator);
        const tokens = separator === -1 ? [] : entry.slice(separator + 1).split(",");
        const options = tokens.filter((token) => token !== "ro" && token !== "rw").join(",");
        const projected = planService.mounts.find((mount) => String(mount.target) === target);
        requireProducedValue(projected, match, "ServicePlan.mounts");
        expect<unknown>(projected).toEqual({
          type: "tmpfs",
          origin: "authored",
          target,
          readOnly: tokens.includes("ro"),
          ...(options.length === 0 ? {} : { options }),
        });
      }
      return true;
    case "direct": {
      const target = entry.planTarget[0];
      if (target === undefined) throw new ComposeFixtureOutcomeError(`Empty plan target for ${root}`);
      const produced = valueAt(planService, target);
      requireProducedValue(produced, match, `ServicePlan.${target}`);
      expect(produced).toEqual(valueAt(service, metadata.configTarget ?? root));
      return true;
    }
    default: {
      const exhaustive: never = planAssertion;
      throw new ComposeFixtureOutcomeError(`Unhandled plan assertion: ${exhaustive}`);
    }
  }
};
