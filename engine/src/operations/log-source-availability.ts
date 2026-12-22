import { CapabilityError, ToolingExecError } from "@lando/sdk/errors";
import { type AppPlanBase, LogSourceId, RESERVED_LOG_SOURCE_ID, type ServicePlan } from "@lando/sdk/schema";
import type { LogOptions, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { buildAppKind } from "../services/build-app-kind.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { runtimeFollowLogSources } from "../services/redirect-log-sources.ts";

/** One service to read, with the sources its provider can serve. */
export interface ReadableServiceLogs {
  readonly service: ServicePlan;
  readonly selection: Pick<LogOptions, "sources" | "source">;
}

interface UnavailableLogSource {
  readonly service: ServicePlan;
  readonly source: ReturnType<typeof runtimeFollowLogSources>[number];
}

const unknownSourceError = (
  requested: string,
  services: ReadonlyArray<ServicePlan>,
): ToolingExecError | undefined => {
  const known = new Set<string>([RESERVED_LOG_SOURCE_ID]);
  for (const service of services) {
    for (const source of service.logSources ?? []) known.add(String(source.id));
  }
  if (known.has(requested)) return undefined;
  const available = [...known].sort().join(", ");
  return new ToolingExecError({
    message: `logs: unknown log source "${requested}" (available: ${available}).`,
    tool: "app:logs",
    remediation: `Pass --source with one of: ${available}.`,
  });
};

const unavailableSourceError = (
  plan: AppPlanBase,
  provider: RuntimeProviderShape,
  { service, source }: UnavailableLogSource,
): CapabilityError => {
  const fix = `make service ${service.name} write that log to stdout or stderr, or run the app on a provider that can read log files inside containers.`;
  return new CapabilityError({
    message: `logs: log source ${source.id} of service ${service.name} is unavailable because it is a file inside the container (${source.path}) and provider ${provider.id} cannot read log files there.`,
    service: String(service.name),
    feature: `log source ${source.id}`,
    capability: "serviceLogSources",
    providerId: provider.id,
    // Only `lando logs` has a --source flag.
    remediation:
      buildAppKind(plan) === "user"
        ? `Run \`lando logs -s ${service.name} --source console\` to read the service's console output. To read ${source.id}, ${fix}`
        : `To read ${source.id}, ${fix}`,
  });
};

const warnSkippedSources = (
  plan: AppPlanBase,
  provider: RuntimeProviderShape,
  skipped: ReadonlyArray<UnavailableLogSource>,
) =>
  publishCommandWarnings([
    {
      code: "LANDO_LOG_SOURCES_SKIPPED",
      message: `Provider ${provider.id} cannot read log files inside containers, so these log sources were skipped: ${skipped
        .map(({ service, source }) => `${service.name} ${source.id} (${source.path})`)
        .join(", ")}.`,
      remediation: `To read them, make each service write these logs to stdout or stderr, or run the app on a provider that can read log files inside containers.${
        buildAppKind(plan) === "user"
          ? " To read console output without this warning, add `--source console`."
          : ""
      }`,
      context: {
        provider: provider.id,
        sources: skipped.map(({ service, source }) => `${service.name}:${source.id}`).join(","),
      },
    },
  ]);

/**
 * Decides what each selected service contributes. A file source the provider cannot read fails when
 * it is required or when `requested` leaves nothing else to read; any other one is reported and skipped.
 */
export const selectReadableLogs = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  provider: RuntimeProviderShape,
  services: ReadonlyArray<ServicePlan>,
  requested: string | undefined,
): Effect.fn.Return<ReadonlyArray<ReadableServiceLogs>, CapabilityError | ToolingExecError> {
  if (requested === RESERVED_LOG_SOURCE_ID)
    return services.map((service) => ({ service, selection: { sources: [] } }));
  const unknown = requested === undefined ? undefined : unknownSourceError(requested, services);
  if (unknown !== undefined) return yield* Effect.fail(unknown);

  const readsFiles = provider.capabilities.serviceLogSources;
  const readable: ReadableServiceLogs[] = [];
  const unavailable: UnavailableLogSource[] = [];
  for (const service of services) {
    const wanted = (service.logSources ?? []).filter(
      (source) => requested === undefined || String(source.id) === requested,
    );
    const sources = readsFiles ? wanted : wanted.filter((source) => source.strategy !== "follow");
    if (!readsFiles)
      unavailable.push(...runtimeFollowLogSources(wanted).map((source) => ({ service, source })));
    if (requested === undefined) readable.push({ service, selection: { sources } });
    else if (sources.length > 0)
      readable.push({ service, selection: { sources, source: LogSourceId.make(requested) } });
  }

  const blocking =
    unavailable.find(({ source }) => source.required) ?? (readable.length === 0 ? unavailable[0] : undefined);
  if (blocking !== undefined) return yield* Effect.fail(unavailableSourceError(plan, provider, blocking));
  if (unavailable.length > 0) yield* warnSkippedSources(plan, provider, unavailable);
  return readable;
});
