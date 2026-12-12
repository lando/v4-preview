import { hostEventsShellConfigError } from "@lando/engine/config/global-config";
import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import { RuntimeLayerFactory } from "@lando/engine/runtime/runtime-layer-factory";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import * as LandoConfigService from "@lando/engine/services/config";
import { HostExecutionDefaults } from "@lando/engine/services/host-execution-context";
import { CORE_VERSION } from "@lando/engine/version";
import { ConfigError } from "@lando/sdk/errors";
import { HostEnvironment } from "@lando/sdk/services";
import * as StateStore from "@lando/state-store/service";
import { Context, Effect, Layer, Option, Result, Schema, type Scope } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { interruptOnAbort } from "../interrupt-on-abort";
import type { DoctorOptions } from "./doctor";
import type {
  DoctorFinding,
  DoctorReport,
  DoctorSectionFinding,
  DoctorSectionId,
  DoctorSolution,
} from "./doctor-contract";
import { HostDnsResolver } from "./doctor-host-dns";
import { collectDoctorReport } from "./doctor-report";
import {
  type DoctorContexts,
  doctorSections,
  selectedDoctorSections,
  wantsDoctorRuntime,
} from "./doctor-sections";
import { doctorSectionBudgetMs, isolateDoctorSection } from "./doctor-self";
import { resolveSecretsRedactor } from "./secrets-redactor";

const BOOTSTRAP_REMEDIATION: DoctorSolution = {
  kind: "manual",
  description:
    "Lando could not start its provider runtime, so provider diagnostics were skipped. Validate config.yml with `lando config validate`; repair it with `lando config edit`, or remove a conflicting plugin with `lando plugin:remove <name>` and reinstall it with `lando plugin:add <spec>`.",
  command: "lando config validate",
};

export const resilientDoctorReport = Effect.fn("Doctor.resilientReport")(
  (options: DoctorOptions = {}): Effect.Effect<DoctorReport, never, RuntimeLayerFactory> =>
    interruptOnAbort(collectResilientDoctorReport(options), options.signal),
);

const globalConfigFinding = (
  error: ConfigError | undefined,
  redact: (value: string) => string,
): DoctorFinding => {
  if (error === undefined)
    return { name: "global-config", status: "pass", severity: "info", context: {}, solutions: [] };
  return {
    name: "global-config",
    status: "fail",
    severity: "error",
    context: {
      message: redact(error.message),
      ...(error.path === undefined ? {} : { path: redact(error.path) }),
    },
    solutions: [{ kind: "manual", description: redact(error.remediation), command: "lando config validate" }],
    details: Schema.encodeSync(ConfigError)(error),
  };
};

const withSection = (section: DoctorSectionId, finding: DoctorFinding): DoctorSectionFinding => ({
  section,
  ...finding,
});

const collectResilientDoctorReport = Effect.fnUntraced(function* (
  options: DoctorOptions,
): Effect.fn.Return<DoctorReport, never, RuntimeLayerFactory | Scope.Scope> {
  const cliInvocation = yield* CliInvocation;
  const sourceEnv = { ...(options.env ?? cliInvocation.env) };
  const withInvocationEnv = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    const withEnv = effect.pipe(Effect.provideService(HostEnvironment, sourceEnv));
    if (options.env === undefined) return withEnv;
    return withEnv.pipe(
      Effect.provideService(HostExecutionDefaults, {
        cwd: cliInvocation.cwd,
        env: sourceEnv,
        platform: process.platform,
      }),
    );
  };
  const { redactor } = yield* withInvocationEnv(resolveSecretsRedactor({ sourceEnv }));
  const redact = redactor.redactString;
  const budgetMs = doctorSectionBudgetMs(sourceEnv);
  const table = doctorSections({ options, sourceEnv, budgetMs, redact });
  const captured = yield* Effect.serviceOption(LandoConfigService.GlobalConfigSources);
  const configLayer = Option.isSome(captured)
    ? LandoConfigService.layerWith(captured.value)
    : LandoConfigService.layer;
  const config = yield* isolateDoctorSection({
    section: "global-config",
    effect: withInvocationEnv(Effect.result(Layer.build(configLayer))),
    fallback: undefined,
    budgetMs,
    redact,
    solutions: [
      {
        kind: "manual",
        description: "Repair global configuration before rerunning doctor.",
        command: "lando config validate",
      },
    ],
  });
  let contexts: DoctorContexts = {};
  const initialChecks: DoctorSectionFinding[] = config.self === undefined ? [] : [config.self];
  const configResult = config.value;
  if (configResult !== undefined) {
    if (Result.isFailure(configResult)) {
      initialChecks.push(withSection("global-config", globalConfigFinding(configResult.failure, redact)));
    } else {
      const snapshot = Context.get(configResult.success, LandoConfigService.GlobalConfigSnapshot);
      yield* publishCommandWarnings(yield* snapshot.takeWarnings);
      const resolver = yield* Effect.serviceOption(HostDnsResolver);
      const dnsLayer = Option.isSome(resolver)
        ? Layer.succeed(HostDnsResolver, resolver.value)
        : HostDnsResolver.layer;
      const support = yield* Layer.build(
        Layer.merge(StateStore.layerWith({ writer: CORE_VERSION }), dnsLayer),
      ).pipe(Effect.provide(configResult.success));
      const configContext = Context.merge(configResult.success, support);
      contexts = { config: configContext };
      const hostEventsError = hostEventsShellConfigError(
        snapshot.config.hostEvents,
        snapshot.paths.configFile,
      );
      initialChecks.push(withSection("global-config", globalConfigFinding(hostEventsError, redact)));
      const selected = selectedDoctorSections(table, options);
      if (selected.some(wantsDoctorRuntime)) {
        const runtimeLayerFactory = yield* RuntimeLayerFactory;
        const runtime = runtimeLayerFactory.make(
          cliRuntimeOptions({ bootstrap: "provider", telemetry: false, plugins: { policy: "discovery" } }),
          snapshot,
        );
        const built = yield* isolateDoctorSection({
          section: "provider",
          probe: "provider-bootstrap",
          effect: withInvocationEnv(Layer.build(runtime).pipe(Effect.provide(configContext))),
          fallback: undefined,
          budgetMs,
          redact,
          solutions: [BOOTSTRAP_REMEDIATION],
        });
        if (built.self !== undefined) initialChecks.push(built.self);
        if (built.value !== undefined)
          contexts = { config: configContext, runtime: Context.merge(configContext, built.value) };
      }
      if (contexts.runtime === undefined && selected.some(({ id }) => id === "state-compatibility")) {
        const factory = yield* RuntimeLayerFactory;
        const inventory = factory.makeProviderInventory?.(
          cliRuntimeOptions({ bootstrap: "plugins", telemetry: false, plugins: { policy: "discovery" } }),
          snapshot,
        );
        if (inventory !== undefined) {
          const built = yield* isolateDoctorSection({
            section: "state-compatibility",
            probe: "applied-state-inventory",
            effect: withInvocationEnv(Layer.build(inventory).pipe(Effect.provide(configContext))),
            fallback: undefined,
            budgetMs,
            redact,
          });
          if (built.self !== undefined) initialChecks.push(built.self);
          if (built.value !== undefined) contexts = { config: Context.merge(configContext, built.value) };
        }
      }
    }
  }
  return yield* withInvocationEnv(collectDoctorReport({ options, contexts, initialChecks }));
}, Effect.scoped);
