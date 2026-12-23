import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  ObservedPublication,
  type PublicationObservation,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ProviderError, ServiceRuntimeInfo, ServiceSelector } from "@lando/sdk/services";
import { DateTime, Effect, Option, Schema } from "effect";
import type {
  EngineHttpApi,
  EngineHttpRequest,
  EngineHttpResponse,
  ProviderErrorContext,
} from "../engine-api.ts";
import { missingApi, missingService, parseEngineJson } from "../engine-errors.ts";
import { APP_ROOT_LABEL } from "../labels.ts";
import { containerOwnershipLabels } from "../native-ownership.ts";
import { serviceContainerName } from "../plan.ts";
import { redactDetails, redactorFor, withApiReason } from "../redact.ts";
import {
  type EngineContainerState,
  containerStartedAt,
  parkedRunObservation,
  restartCountFromInspect,
  runObservationFromInspectState,
} from "../run-observation.ts";
import { inspectContainerLabels } from "./bring-up-recreate.ts";
import { mountObservationFromInspect } from "./inspect-mounts.ts";
import { stopObservationFromInspect } from "./inspect-stop.ts";

export interface ContainerInspect {
  readonly Id?: string;
  readonly Image?: string;
  readonly State?: EngineContainerState;
  readonly NetworkSettings?: {
    readonly Ports?: Record<string, Array<{ readonly HostIp?: string; readonly HostPort?: string }> | null>;
  };
}

const PublicationInspect = Schema.Struct({
  NetworkSettings: Schema.Struct({
    Ports: Schema.Record(
      Schema.String,
      Schema.Union([
        Schema.Null,
        Schema.Array(Schema.Struct({ HostIp: Schema.String, HostPort: Schema.String })),
      ]),
    ),
  }),
});

export { mountObservationFromInspect } from "./inspect-mounts.ts";
export { stopObservationFromInspect } from "./inspect-stop.ts";

export const publicationObservationFromInspect = (inspect: unknown): PublicationObservation => {
  const decoded = Schema.decodeUnknownOption(PublicationInspect)(inspect);
  if (Option.isNone(decoded)) return { status: "unknown" };
  const bindings: ObservedPublication[] = [];
  for (const [key, values] of Object.entries(decoded.value.NetworkSettings.Ports)) {
    const match = /^(\d+)\/(tcp|udp)$/u.exec(key);
    const port = Number(match?.[1]);
    const transport = match?.[2];
    if (!Number.isInteger(port) || port < 1 || port > 65535 || (transport !== "tcp" && transport !== "udp")) {
      return { status: "unknown" };
    }
    for (const value of values ?? []) {
      const binding = {
        port,
        transport,
        bindAddress: value.HostIp === "" ? "0.0.0.0" : value.HostIp,
        hostPort: Number(value.HostPort),
      };
      if (!/^\d+$/u.test(value.HostPort) || !Schema.is(ObservedPublication)(binding)) {
        return { status: "unknown" };
      }
      bindings.push(binding);
    }
  }
  return { status: "present", bindings };
};

export interface InspectOptions {
  readonly api?: EngineHttpApi;
  readonly ctx: ProviderErrorContext;
}

const containerName = (plan: AppPlanBase, service: ServicePlan) => serviceContainerName(plan, service.name);

const request = (
  deps: { readonly api: EngineHttpApi; readonly ctx: ProviderErrorContext },
  input: EngineHttpRequest,
  operation: string,
): Effect.Effect<EngineHttpResponse, ProviderError> =>
  deps.api.request === undefined ? Effect.fail(missingApi(deps.ctx, operation)) : deps.api.request(input);

export const inspect = Effect.fn("RuntimeProvider.inspect")(function* (
  plan: AppPlanBase,
  target: ServiceSelector,
  options: InspectOptions,
): Effect.fn.Return<ServiceRuntimeInfo, ProviderError> {
  const ctx = options.ctx;
  const service = plan.services[target.service];
  if (service === undefined) {
    return yield* Effect.fail(missingService(ctx, target, "inspect"));
  }
  if (options.api === undefined) {
    return yield* Effect.fail(missingApi(ctx, "inspect"));
  }

  const deps = { api: options.api, ctx };

  const response = yield* request(
    deps,
    {
      method: "GET",
      path: `/containers/${encodeURIComponent(containerName(plan, service))}/json`,
    },
    "inspect",
  );

  if (response.status === 404) {
    return {
      app: plan.id,
      appRoot: plan.root,
      service: service.name,
      providerId: plan.provider,
      status: "absent",
      publications: { status: "missing" },
      mounts: { status: "missing" },
    };
  }
  if (response.status < 200 || response.status >= 300) {
    yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: ctx.providerId,
        operation: "inspect",
        message: withApiReason(
          `provider-${ctx.providerId} inspect failed with HTTP ${response.status}.`,
          {
            body: response.body,
          },
          redactorFor(ctx),
        ),
        details: redactDetails({ service: service.name, body: response.body }, redactorFor(ctx)),
        remediation: ctx.remediation,
      }),
    );
  }

  const decoded = (yield* parseEngineJson(response, ctx, "inspect")) as ContainerInspect;
  const labels = inspectContainerLabels(decoded);
  const expectedOwnership = containerOwnershipLabels(plan, service.name);
  // Even incoherent labels cannot make an explicitly foreign root this plan's service.
  if (labels[APP_ROOT_LABEL] !== undefined && labels[APP_ROOT_LABEL] !== expectedOwnership[APP_ROOT_LABEL]) {
    return {
      app: plan.id,
      appRoot: plan.root,
      service: service.name,
      providerId: plan.provider,
      status: "unknown",
      publications: { status: "unknown" },
      mounts: { status: "unknown" },
      labels,
    };
  }
  const run = parkedRunObservation(runObservationFromInspectState(decoded.State), labels);
  const startedAt = containerStartedAt(decoded.State);
  const stop = stopObservationFromInspect(decoded);
  const restartCount = restartCountFromInspect(decoded);
  return {
    app: plan.id,
    appRoot: plan.root,
    service: service.name,
    providerId: plan.provider,
    ...run,
    ...(typeof decoded.Id === "string" && decoded.Id.length > 0 ? { containerId: decoded.Id } : {}),
    ...(typeof decoded.Image === "string" && decoded.Image.length > 0
      ? { imageIdentity: decoded.Image }
      : {}),
    publications: publicationObservationFromInspect(decoded),
    mounts: mountObservationFromInspect(decoded),
    ...(stop === undefined ? {} : { stop }),
    ...(restartCount === undefined ? {} : { restartCount }),
    ...(startedAt === undefined ? {} : { lastStartedAt: DateTime.toDate(startedAt) }),
    labels,
  };
});
