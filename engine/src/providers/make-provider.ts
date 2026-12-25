import { type ContainerLogTokens, StartFailureLogRedactor } from "@lando/container-runtime/redact";
import { planRedactionValues } from "@lando/redaction/plan-values";
import { redactProviderError } from "@lando/redaction/provider-error";
import {
  RedactionService,
  collectHostSecretEnvValues,
  createStandaloneRedactor,
} from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import {
  HealthcheckError,
  ProviderCapabilityError,
  ProviderUnavailableError,
  ServiceExecError,
} from "@lando/sdk/errors";
import type { LandoPluginContext, RuntimeProviderContribution } from "@lando/sdk/plugins";
import type { AppPlanBase } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import {
  AppPlanSanitizer,
  type ConfigService,
  ContainerHelperAssets,
  Downloader,
  EventService,
  HostEnvironment,
  PathsService,
  ProcessRunner,
  RuntimeNetworkSettings,
} from "@lando/sdk/services";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Clock, Context, Effect, Option } from "effect";
import { type GlobalConfigSnapshot, GlobalConfigSources } from "../services/config.ts";
import { resolveScopedHostEnv } from "../services/host-execution-context.ts";
import { proxyCredentialRedactions } from "../services/proxy-redaction.ts";
import { resolveRuntimeNetworkSettings } from "../services/runtime-network.ts";
import {
  type HostProbeRunners,
  interruptOnAbort,
  prepareHealthcheckAttempt,
  validateHealthcheckExecution,
} from "../subsystems/healthcheck/attempt.ts";
import { withProviderErrorRedaction } from "./error-policy.ts";
import { withOutputRegistration } from "./output-policy.ts";
import { registerProviderOutput } from "./output-redaction.ts";
import { forgetProvider, reuseProvider } from "./selection-cache.ts";

interface ProviderRuntimeContext {
  readonly hostProbeRunners?: HostProbeRunners;
  readonly paths: Context.Service.Shape<typeof PathsService>;
  readonly downloader: Context.Service.Shape<typeof Downloader>;
  readonly containerHelperAssets: Context.Service.Shape<typeof ContainerHelperAssets>;
  readonly appPlanSanitizer: Context.Service.Shape<typeof AppPlanSanitizer>;
  readonly eventService: Option.Option<Context.Service.Shape<typeof EventService>>;
  readonly redaction: Option.Option<Context.Service.Shape<typeof RedactionService>>;
  readonly privateFileAccess: PrivateFileAccess;
  readonly errorRedactor: Redactor;
  readonly configService: Context.Service.Shape<typeof ConfigService>;
  readonly configSources: Option.Option<Context.Service.Shape<typeof GlobalConfigSources>>;
  readonly configSnapshot: Option.Option<Context.Service.Shape<typeof GlobalConfigSnapshot>>;
  /** The host environment `errorRedactor` was built from. */
  readonly errorRedactorEnv: Readonly<Record<string, string | undefined>>;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
}

export const makeProviderFactory = (services: ProviderRuntimeContext) => {
  const {
    paths,
    downloader,
    containerHelperAssets,
    appPlanSanitizer,
    eventService,
    redaction,
    privateFileAccess,
    errorRedactor,
  } = services;
  const networkSettings = Effect.fnUntraced(function* (
    env: Readonly<Record<string, string | undefined>> | undefined,
  ) {
    const configReadAt = Option.isSome(services.configSnapshot)
      ? services.configSnapshot.value.coldConfig.readAt
      : yield* Clock.currentTimeMillis;
    const settings = yield* resolveRuntimeNetworkSettings(
      services.configService,
      env ?? process.env,
      configReadAt,
    ).pipe(
      Effect.provide(
        Option.match(services.configSources, {
          onNone: Context.empty,
          onSome: (sources) => Context.make(GlobalConfigSources, sources),
        }),
      ),
    );
    const { http, https } = settings.proxy ?? {};
    if (Option.isSome(redaction))
      yield* redaction.value.registerValues(
        proxyCredentialRedactions([http, https].filter((url) => url !== undefined)),
        // Every command registers these, and a short user name is part of many ordinary words.
        { match: "whole-token" },
      );
    return settings;
  });
  return (
    descriptor: { readonly contribution: RuntimeProviderContribution; readonly context: LandoPluginContext },
    desired?: AppPlanBase,
  ) =>
    Effect.gen(function* () {
      const effectiveEnv = yield* resolveScopedHostEnv(services.hostEnv);
      const selectErrorEnv =
        effectiveEnv === undefined || effectiveEnv === services.hostEnv
          ? services.errorRedactorEnv
          : { ...effectiveEnv };
      const selectErrorRedactor =
        selectErrorEnv === services.errorRedactorEnv
          ? errorRedactor
          : redaction._tag === "Some"
            ? yield* redaction.value.forProfile("secrets", { hostEnv: selectErrorEnv })
            : createStandaloneRedactor("secrets", { hostEnv: selectErrorEnv });
      const envContainerHelperAssets =
        effectiveEnv === undefined
          ? containerHelperAssets
          : ContainerHelperAssets.of({
              locate: (target) =>
                containerHelperAssets
                  .locate(target)
                  .pipe(Effect.provideService(HostEnvironment, effectiveEnv)),
              resolve: (target) =>
                containerHelperAssets
                  .resolve(target)
                  .pipe(Effect.provideService(HostEnvironment, effectiveEnv)),
            });
      const { contribution, context } = descriptor;
      const provider = reuseProvider({
        registry: services,
        id: contribution.id,
        captured: [
          effectiveEnv,
          Option.getOrUndefined(yield* Effect.serviceOption(ProcessRunner)),
          Option.getOrUndefined(yield* Effect.serviceOption(RedactionService)),
        ],
        build: networkSettings(effectiveEnv).pipe(
          Effect.flatMap((settings) =>
            contribution.make(context).pipe(Effect.provideService(RuntimeNetworkSettings, settings)),
          ),
          Effect.provideService(PathsService, paths),
          Effect.provideService(Downloader, downloader),
          Effect.provideService(ContainerHelperAssets, envContainerHelperAssets),
          Effect.provideService(AppPlanSanitizer, appPlanSanitizer),
          effectiveEnv === undefined
            ? (effect) => effect
            : Effect.provideService(HostEnvironment, effectiveEnv),
        ),
      }).pipe(
        Effect.map((runtime) =>
          withProviderErrorRedaction(
            {
              ...withOutputRegistration(runtime, (target, origin) => {
                if (redaction._tag === "None")
                  return Effect.fail(
                    new ProviderUnavailableError({
                      providerId: runtime.id,
                      operation: "registerOutput",
                      message: "Output redaction is unavailable.",
                      remediation:
                        "Provide RedactionService when constructing the runtime provider registry.",
                    }),
                  );
                const selected =
                  target.plan === undefined && desired?.id === target.app
                    ? { ...target, plan: desired }
                    : target;
                return contribution.appliedStateInventory(context).pipe(
                  Effect.flatMap(({ plans }) =>
                    registerProviderOutput({
                      target: selected,
                      provider: runtime,
                      appliedPlans: plans,
                      origin,
                    }),
                  ),
                  Effect.provideService(PathsService, paths),
                  Effect.provideService(PrivateFileAccessService, privateFileAccess),
                  Effect.provideService(RedactionService, redaction.value),
                );
              }),
              apply: Effect.fnUntraced(function* (plan, options) {
                yield* validateHealthcheckExecution(plan, services.hostProbeRunners ?? {});
                const applyEnv = (yield* resolveScopedHostEnv(effectiveEnv)) ?? process.env;
                const values = planRedactionValues(plan);
                const redactorOptions = {
                  hostEnv: { ...applyEnv },
                  // `selectErrorRedactor` reads the log lines again. Everything it knows is masked here
                  // too, or it could meet a secret with a piece already replaced and miss the rest.
                  redactionTokens: [...values.substring, ...collectHostSecretEnvValues(selectErrorEnv)],
                  wholeTokenValues: values.wholeToken,
                };
                if (redaction._tag === "Some") {
                  yield* redaction.value.registerValues(values.substring);
                  yield* redaction.value.registerValues(values.wholeToken, { match: "whole-token" });
                }
                const logRedactorFor = (own: ContainerLogTokens) => {
                  const profile = {
                    ...redactorOptions,
                    authoritativeTokens: own.authoritativeTokens,
                    wholeTokenValues: [...values.wholeToken, ...own.wholeTokenValues],
                  };
                  return redaction._tag === "Some"
                    ? redaction.value.forProfile("secrets", profile)
                    : Effect.sync(() => createStandaloneRedactor("secrets", profile));
                };
                // A gate may probe a dependency this apply does not name.
                const probePlan =
                  options.completionPlan === undefined
                    ? plan
                    : { ...plan, services: { ...options.completionPlan.services, ...plan.services } };
                return yield* runtime
                  .apply(plan, {
                    ...options,
                    executeReadinessAttempt: (service, probe) =>
                      interruptOnAbort(
                        prepareHealthcheckAttempt({
                          probe,
                          service,
                          app: plan.id,
                          plan: probePlan,
                          exec: runtime.exec,
                          ...(services.hostProbeRunners === undefined
                            ? {}
                            : { runners: services.hostProbeRunners }),
                          ...(options.signal === undefined ? {} : { signal: options.signal }),
                        }).pipe(
                          mapFailures((error) =>
                            error instanceof HealthcheckError
                              ? new ServiceExecError({
                                  providerId: runtime.id,
                                  service: String(service),
                                  operation: "readiness",
                                  message: error.message,
                                  remediation: error.remediation,
                                })
                              : error,
                          ),
                          Effect.flatMap((attempt) => attempt.run),
                        ),
                        options.signal,
                      ),
                  })
                  .pipe(Effect.provideService(StartFailureLogRedactor, logRedactorFor));
              }),
              setup: (options) =>
                runtime.setup(options).pipe(Effect.ensuring(forgetProvider(services, contribution.id))),
            },
            selectErrorRedactor,
          ),
        ),
        mapFailures((cause) =>
          redactProviderError(
            cause instanceof ProviderCapabilityError
              ? new ProviderUnavailableError({
                  providerId: cause.providerId,
                  operation: cause.operation,
                  message: cause.message,
                  ...(cause.details === undefined ? {} : { details: cause.details }),
                  remediation: cause.remediation,
                  cause,
                })
              : cause,
            selectErrorRedactor,
          ),
        ),
      );
      return yield* eventService._tag === "Some"
        ? provider.pipe(Effect.provideService(EventService, eventService.value))
        : provider;
    });
};
